import { createDecipheriv } from 'node:crypto';

/** The secret js-controller uses when `system.config` has none (`DEFAULT_SECRET` of js-controller) */
export const DEFAULT_SECRET = 'Zgfr56gFe87jJOM';

/** Prefix of a value encrypted with AES-192-CBC, the format of js-controller 3 and newer */
const AES_PREFIX = '$/aes-192-cbc:';

/**
 * Decrypt a value of `encryptedNative` the way js-controller does (`tools.decrypt`)
 *
 * Values encrypted with AES-192-CBC look like `$/aes-192-cbc:<iv hex>:<data hex>`. Everything else -
 * and every value of a system whose secret is no 48-digit hex key - uses the old XOR encryption.
 *
 * @param key the secret of `system.config`
 * @param value the encrypted value
 * @returns the plain value
 */
export function decrypt(key: string, value: string): string {
    if (!value.startsWith(AES_PREFIX) || !/^[0-9a-f]{48}$/.test(key)) {
        let result = '';
        for (let i = 0; i < value.length; i++) {
            result += String.fromCharCode(key[i % key.length].charCodeAt(0) ^ value.charCodeAt(i));
        }
        return result;
    }
    const textParts = value.split(':', 3);
    const iv = Buffer.from(textParts[1], 'hex');
    const encryptedText = Buffer.from(textParts[2], 'hex');
    const decipher = createDecipheriv('aes-192-cbc', Buffer.from(key, 'hex'), iv);
    return Buffer.concat([decipher.update(encryptedText), decipher.final()]).toString();
}

/**
 * Return the configuration of an instance with the attributes of `encryptedNative` decrypted
 *
 * The adapter itself gets these attributes decrypted in `this.config`, so a compose file has to see
 * them the same way: `${config.password}` must hand the password to the container, not its cipher text.
 * Like js-controller, only top-level string attributes are decrypted. The native object of the
 * instance is not changed.
 *
 * @param options what to decrypt
 * @param options.native `native` of the instance object
 * @param options.encryptedNative `encryptedNative` of the instance object
 * @param options.getSecret returns the secret of `system.config`, called only if there is something to decrypt
 * @param options.onError called for an attribute that cannot be decrypted; it keeps its encrypted value then
 * @returns the decrypted configuration and the plain values, to mask them in logs
 */
export async function decryptNative(options: {
    native: ioBroker.AdapterConfig | Record<string, any> | undefined;
    encryptedNative: string[] | undefined;
    getSecret: () => Promise<string | undefined>;
    onError: (attr: string, error: Error) => void;
}): Promise<{ config: Record<string, any>; secrets: string[] }> {
    const config: Record<string, any> = { ...(options.native || {}) };
    const secrets: string[] = [];
    const attributes = Array.isArray(options.encryptedNative)
        ? options.encryptedNative.filter(attr => typeof config[attr] === 'string' && config[attr])
        : [];
    if (!attributes.length) {
        return { config, secrets };
    }
    const secret = (await options.getSecret()) || DEFAULT_SECRET;
    for (const attr of attributes) {
        try {
            config[attr] = decrypt(secret, config[attr]);
            if (config[attr]) {
                secrets.push(config[attr]);
            }
        } catch (e) {
            options.onError(attr, e as Error);
        }
    }
    return { config, secrets };
}

/**
 * Replace the given secrets in a text with `***`, for log lines that show a rendered configuration
 *
 * A secret is also found in its JSON-escaped form, as it appears in the output of `JSON.stringify()`.
 *
 * @param text the text to clean
 * @param secrets the plain secrets
 * @returns the text without the secrets
 */
export function maskSecrets(text: string, secrets: string[]): string {
    if (!secrets.length) {
        return text;
    }
    const forms = new Set<string>();
    for (const secret of secrets) {
        forms.add(secret);
        forms.add(JSON.stringify(secret).slice(1, -1));
    }
    // longest first, so a secret that contains another one is masked as a whole
    for (const form of [...forms].filter(f => f).sort((a, b) => b.length - a.length)) {
        text = text.split(form).join('***');
    }
    return text;
}
