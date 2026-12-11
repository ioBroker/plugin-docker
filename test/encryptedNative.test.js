const crypto = require('node:crypto');
const DockerPluginModule = require('../build/cjs/index.js');
const DockerManagerOfOwnContainers = require('../build/cjs/lib/DockerManagerOfOwnContainers');
const { decrypt, maskSecrets, DEFAULT_SECRET } = require('../build/cjs/lib/secrets');

const DockerPlugin = DockerPluginModule.default || DockerPluginModule;
const Manager = DockerManagerOfOwnContainers.default || DockerManagerOfOwnContainers;

// A secret as js-controller creates it in system.config: 24 random bytes as hex
const SECRET = crypto.randomBytes(24).toString('hex');

/** Encrypt as js-controller does with a valid secret (tools.encrypt) */
function encryptAes(key, value) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-192-cbc', Buffer.from(key, 'hex'), iv);
    const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
    return `$/aes-192-cbc:${iv.toString('hex')}:${encrypted.toString('hex')}`;
}

/** Encrypt with the XOR method of old installations (tools.encryptLegacy) */
function encryptLegacy(key, value) {
    let result = '';
    for (let i = 0; i < value.length; i++) {
        result += String.fromCharCode(key[i % key.length].charCodeAt(0) ^ value.charCodeAt(i));
    }
    return result;
}

/**
 * Run the plugin init with the given instance object and return the environment of the service and
 * everything that went to the log. The manager's init() is stubbed out, it would talk to the daemon.
 */
async function render(instanceObj, systemConfig) {
    const logged = [];
    const logger = level => msg => logged.push(`${level}: ${msg}`);
    const originalInit = Manager.prototype.init;
    Manager.prototype.init = async function () {};
    try {
        const plugin = new DockerPlugin({
            pluginScope: 'adapter',
            parentNamespace: 'system.adapter.secret-test.0',
            pluginNamespace: 'system.adapter.secret-test.0.plugins.docker',
            pluginLogNamespace: 'secret-test.0',
            log: {
                silly: logger('silly'),
                debug: logger('debug'),
                info: logger('info'),
                warn: logger('warn'),
                error: logger('error'),
            },
            iobrokerConfig: {},
            parentPackage: { name: 'iobroker.secret-test' },
            adapterDir: __dirname,
        });
        plugin.getObject = async id => (id === 'system.config' ? systemConfig : instanceObj);

        await plugin.init({ iobDockerComposeFiles: ['docker-compose-secret.yaml'] });
        await plugin.destroy();

        return { environment: plugin.configurations[0].environment, logged };
    } finally {
        Manager.prototype.init = originalInit;
    }
}

describe('encryptedNative', () => {
    it('should decrypt AES and legacy values like js-controller', () => {
        if (decrypt(SECRET, encryptAes(SECRET, 'pässwörd "1"')) !== 'pässwörd "1"') {
            throw new Error('AES value was not decrypted');
        }
        if (decrypt('Zgfr56gFe87jJOM', encryptLegacy('Zgfr56gFe87jJOM', 'old-secret')) !== 'old-secret') {
            throw new Error('Legacy value was not decrypted');
        }
    });

    it('should hand the decrypted values of encryptedNative to the compose file', async () => {
        const native = {
            password: encryptAes(SECRET, 'top-secret-password-0123456789'),
            legacy: encryptAes(SECRET, 'second secret'),
            plain: 'not encrypted at all',
            notListed: encryptAes(SECRET, 'stays encrypted'),
        };
        const { environment } = await render(
            {
                _id: 'system.adapter.secret-test.0',
                native,
                encryptedNative: ['password', 'legacy', 'missing'],
            },
            { _id: 'system.config', native: { secret: SECRET } },
        );

        if (environment.PASSWORD !== 'top-secret-password-0123456789') {
            throw new Error(`PASSWORD was not decrypted: ${environment.PASSWORD}`);
        }
        if (environment.LEGACY !== 'second secret') {
            throw new Error(`LEGACY was not decrypted: ${environment.LEGACY}`);
        }
        if (environment.PLAIN !== 'not encrypted at all') {
            throw new Error(`PLAIN must stay as it is: ${environment.PLAIN}`);
        }
        // only the attributes of encryptedNative are decrypted, as js-controller does it
        if (environment.NOT_ENCRYPTED !== native.notListed) {
            throw new Error(`NOT_ENCRYPTED must not be touched: ${environment.NOT_ENCRYPTED}`);
        }
    });

    it('should use the default secret when system.config has none', async () => {
        const { environment } = await render(
            {
                _id: 'system.adapter.secret-test.0',
                native: { password: encryptLegacy(DEFAULT_SECRET, 'with default secret') },
                encryptedNative: ['password'],
            },
            null,
        );
        if (environment.PASSWORD !== 'with default secret') {
            throw new Error(`PASSWORD was not decrypted with the default secret: ${environment.PASSWORD}`);
        }
    });

    it('should not write the decrypted values into the log', async () => {
        const { logged } = await render(
            {
                _id: 'system.adapter.secret-test.0',
                native: {
                    password: encryptAes(SECRET, 'top-secret-password-0123456789'),
                    legacy: encryptAes(SECRET, 'with "quotes" and \\ backslash'),
                },
                encryptedNative: ['password', 'legacy'],
            },
            { _id: 'system.config', native: { secret: SECRET } },
        );
        const log = logged.join('\n');
        if (!log.includes('Rendered docker-compose file')) {
            throw new Error(`The rendered configuration was not logged at all:\n${log}`);
        }
        for (const secret of ['top-secret-password-0123456789', 'with \\"quotes\\" and \\\\ backslash']) {
            if (log.includes(secret)) {
                throw new Error(`The log contains a decrypted value:\n${log}`);
            }
        }
    });

    it('should keep the encrypted value and log an error when a value cannot be decrypted', async () => {
        const broken = '$/aes-192-cbc:00112233445566778899aabbccddeeff:00';
        const { environment, logged } = await render(
            {
                _id: 'system.adapter.secret-test.0',
                native: { password: broken },
                encryptedNative: ['password'],
            },
            { _id: 'system.config', native: { secret: SECRET } },
        );
        if (environment.PASSWORD !== broken) {
            throw new Error(`PASSWORD must keep its value: ${environment.PASSWORD}`);
        }
        if (!logged.some(line => line.startsWith('error:') && line.includes('Cannot decrypt attribute password'))) {
            throw new Error(`No error was logged: ${logged.join('\n')}`);
        }
    });

    it('should mask secrets and their JSON form', () => {
        const text = JSON.stringify({ a: 'x "y" z', b: 'plain' });
        const masked = maskSecrets(text, ['x "y" z']);
        if (masked.includes('y') || !masked.includes('plain')) {
            throw new Error(`Not masked correctly: ${masked}`);
        }
    });
});
