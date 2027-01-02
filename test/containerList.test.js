const assert = require('node:assert/strict');
const http = require('node:http');
const DockerManagerModule = require('../build/cjs/lib/DockerManager');

const DockerManager = DockerManagerModule.default || DockerManagerModule;

/** A container as `GET /containers/json` reports it */
function container(name, ports) {
    return {
        Id: '0123456789abcdef',
        Names: [`/${name}`],
        Image: 'alpine:3.20',
        Command: 'sleep 600',
        Created: 1_767_225_600,
        State: 'running',
        Status: 'Up 5 minutes',
        Ports: ports,
        Labels: {},
    };
}

describe('containerList() with the Docker API', () => {
    let server;
    let manager;

    beforeEach(async () => {
        const containers = [
            container('published', [{ IP: '127.0.0.1', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }]),
            // Docker 29 answers this for a running container that exposes no port
            container('without-ports', null),
            container('empty-ports', []),
        ];
        server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url.includes('/containers/json')) {
                res.end(JSON.stringify(containers));
            } else {
                res.end(JSON.stringify({ Version: '29.4.2', ApiVersion: '1.54' }));
            }
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const log = () => {};
        manager = new DockerManager({
            dockerApi: { host: '127.0.0.1', port: server.address().port, protocol: 'http' },
            logger: { silly: log, debug: log, info: log, warn: log, error: log },
            namespace: 'list-test.0',
            quiet: true,
        });
        await manager.isReady();
    });

    afterEach(async () => {
        await manager.destroy();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    it('lists running containers without ports', async () => {
        const list = await manager.containerList();
        assert.deepEqual(
            list.map(({ names, ports }) => ({ names, ports })),
            [
                { names: 'published', ports: '127.0.0.1:8080->80/tcp' },
                { names: 'without-ports', ports: '' },
                { names: 'empty-ports', ports: '' },
            ],
        );
    });
});
