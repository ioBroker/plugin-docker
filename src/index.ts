import { existsSync, readFileSync } from 'node:fs';
import JSON5 from 'json5';

import { PluginBase } from '@iobroker/plugin-base';

import DockerManagerOfOwnContainers from './lib/DockerManagerOfOwnContainers';
import DockerManager from './lib/DockerManager';
import type {
    ContainerConfig,
    ContainerInfo,
    ImageInfo,
    NetworkDriver,
    NetworkInfo,
    VolumeDriver,
    DockerContainerInspect,
    DockerImageTagsResponse,
    VolumeInfo,
    ImageName,
    DiskUsage,
    DockerImageInspect,
    PortBinding,
    Protocol,
    Security,
    VolumeMount,
    LsEntry,
} from './types';

import composeFromYaml, { type ComposeTop } from './lib/parseDockerCompose';
import { composeToContainerConfigs } from './lib/compose2config';
import { walkTheConfig } from './lib/templates';
import { resolveDockerApi, type DockerApiConfig } from './lib/dockerApi';
import { decryptNative, maskSecrets } from './lib/secrets';

export type DockerConfig = ComposeTop;

export {
    DockerManagerOfOwnContainers,
    DockerManager,
    resolveDockerApi,
    type DockerApiConfig,
    type ContainerConfig,
    type ContainerInfo,
    type ImageInfo,
    type NetworkDriver,
    type NetworkInfo,
    type VolumeDriver,
    type VolumeInfo,
    type DockerImageTagsResponse,
    type DockerContainerInspect,
    type ImageName,
    type DiskUsage,
    type DockerImageInspect,
    type PortBinding,
    type Protocol,
    type Security,
    type VolumeMount,
    type LsEntry,
};

export default class DockerPlugin extends PluginBase {
    #dockerManager: DockerManagerOfOwnContainers | null = null;
    #configurations: ContainerConfig[] = [];
    /** Services switched off with `iobEnabled=false`: their containers are stopped if they still run */
    #disabledConfigurations: ContainerConfig[] = [];
    /** The Docker API of iobDockerApi, undefined for the Docker of the host */
    #iobDockerApi: DockerApiConfig | undefined;
    /** Return the Docker configurations that will be managed */
    get configurations(): ContainerConfig[] {
        return this.#configurations;
    }

    /**
     * Register and initialize Docker
     *
     * @param pluginConfig plugin configuration from config files
     */
    async init(pluginConfig: DockerConfig): Promise<void> {
        // Read the instance config
        const instanceObj: ioBroker.InstanceObject | null | undefined = (await this.getObject(
            this.settings.parentNamespace,
        )) as ioBroker.InstanceObject | null | undefined;
        if (!instanceObj) {
            throw new Error(`Cannot find instance object ${this.settings.parentNamespace}`);
        }

        if (!this.settings.adapterDir) {
            // somehow, the adapter used an old plugin-base version. Try to find the adapter directory
            const adapterName = this.settings.parentPackage.name;
            if (existsSync(`${__dirname}/../../${adapterName}`)) {
                this.settings.adapterDir = `${__dirname}/../../${adapterName}`;
            } else if (existsSync(`${__dirname}/../../../${adapterName}`)) {
                this.settings.adapterDir = `${__dirname}/../../../${adapterName}`;
            } else if (existsSync(`${__dirname}/../../../../${adapterName}`)) {
                this.settings.adapterDir = `${__dirname}/../../../../${adapterName}`;
            } else if (existsSync(`${__dirname}/../../../../../${adapterName}`)) {
                this.settings.adapterDir = `${__dirname}/../../../../../${adapterName}`;
            } else if (existsSync(`${__dirname}/../../../../../../${adapterName}`)) {
                this.settings.adapterDir = `${__dirname}/../../../../../../${adapterName}`;
            } else {
                throw new Error('Cannot find adapter directory, please update plugin-base package');
            }
        }
        const instance = parseInt(this.settings.parentNamespace.split('.').pop()!, 10);
        if (isNaN(instance)) {
            throw new Error(`Cannot find instance number in ${this.settings.parentNamespace}`);
        }
        // The templates see the configuration as the adapter does in `this.config`: with the attributes of
        // `encryptedNative` decrypted, so `${config.password}` hands the password to the container.
        const { config: instanceConfig, secrets } = await decryptNative({
            native: instanceObj.native,
            encryptedNative: instanceObj.encryptedNative,
            getSecret: async () => {
                const systemConfig = (await this.getObject('system.config')) as ioBroker.SystemConfigObject | null;
                return systemConfig?.native?.secret;
            },
            onError: (attr, e) =>
                this.log.error(`Cannot decrypt attribute ${attr} of ${this.settings.parentNamespace}: ${e.message}`),
        });
        // The rendered configuration holds these values in plain text: they must not reach the log
        const forLog = (value: unknown): string => maskSecrets(JSON.stringify(value), secrets);

        // The plugin config may hold templates too. iobDockerApi is resolved below, by resolveDockerApi().
        const renderedConfig: DockerConfig = walkTheConfig(pluginConfig, instanceConfig as ioBroker.AdapterConfig, {
            instance,
        });

        // If dockerFiles is specified, read the files and merge them with dockerConfigs
        if (renderedConfig.iobDockerComposeFiles) {
            for (const filePath of renderedConfig.iobDockerComposeFiles) {
                try {
                    const fileContent = readFileSync(`${this.settings.adapterDir}/${filePath}`, 'utf-8');
                    let parsed: Record<string, any> | undefined;
                    if (filePath.endsWith('.json')) {
                        try {
                            parsed = JSON.parse(fileContent);
                        } catch (err) {
                            this.log.error(`Cannot parse docker config file ${filePath}: ${err}`);
                        }
                    } else if (filePath.endsWith('.json5')) {
                        try {
                            parsed = JSON5.parse(fileContent);
                        } catch (err) {
                            this.log.error(`Cannot parse docker config file ${filePath}: ${err}`);
                        }
                    } else if (filePath.endsWith('.yaml') || filePath.endsWith('.yml')) {
                        try {
                            parsed = composeFromYaml(fileContent);
                        } catch (err) {
                            this.log.error(`Cannot parse docker config file ${filePath}: ${err}`);
                        }
                    } else {
                        this.log.warn(`Unknown file extension of docker config file ${filePath}`);
                    }

                    if (parsed) {
                        const pureFileConfig: ComposeTop = walkTheConfig(
                            parsed,
                            instanceConfig as ioBroker.AdapterConfig,
                            {
                                instance,
                            },
                        );
                        this.log.debug(
                            `Rendered docker-compose file for docker ${filePath}: ${forLog(pureFileConfig)}`,
                        );
                        const configs = composeToContainerConfigs(pureFileConfig);
                        for (const config of configs) {
                            // Managing a container is an explicit opt-in: the label has to be set
                            // for the service to be started. A missing label means "not managed" -
                            // this is intentional, do not relax it to `!== false`.
                            if (config.iobEnabled) {
                                this.log.debug(`Use following config for docker ${filePath}: ${forLog(config)}`);
                                this.#configurations.push(config);
                            } else if (config.iobEnabled === false) {
                                // An explicit `false` switches off a service that may have run before,
                                // e.g. the CPU variant of an image after the user selected the GPU variant
                                // that publishes the same port. Its container must not keep running.
                                this.log.debug(
                                    `Service ${config.name} of ${filePath} is disabled, its container will be stopped if it runs`,
                                );
                                this.#disabledConfigurations.push(config);
                            } else {
                                this.log.debug(
                                    `Service ${config.name} of ${filePath} is not managed, because iobEnabled is not set to true`,
                                );
                            }
                        }
                    }
                } catch (err) {
                    this.log.error(`Cannot read docker config file ${filePath}: ${err}`);
                }
            }
        }

        if (!this.#configurations.length && !this.#disabledConfigurations.length) {
            this.log.debug('No Docker containers to manage');
            return;
        }

        // The Docker API the containers run on: the one of the host, or a connection of system.docker
        this.#iobDockerApi = await resolveDockerApi({
            iobDockerApi: pluginConfig.iobDockerApi,
            instanceConfig: instanceConfig as ioBroker.AdapterConfig,
            instance,
            getSystemDocker: () => this.getObject('system.docker'),
            log: this.log,
        });
        // As before: the plugin config holds the resolved connection afterwards. Adapters read it there, with
        // getPluginConfig('docker'), to create a DockerManager of their own for the same Docker.
        if (this.#iobDockerApi) {
            pluginConfig.iobDockerApi = this.#iobDockerApi;
        } else {
            delete pluginConfig.iobDockerApi;
        }

        if (!this.#configurations.length) {
            await this.#stopDisabledContainers();
        } else if (!this.#configurations.find(conf => conf.iobWaitForReady)) {
            await this.#startDockerManager();
        }
    }

    #managerOptions(): ConstructorParameters<typeof DockerManagerOfOwnContainers>[0] {
        return {
            dockerApi: this.#iobDockerApi,
            logger: {
                level: 'silly',
                silly: this.log.silly.bind(this.log),
                debug: this.log.debug.bind(this.log),
                info: this.log.info.bind(this.log),
                warn: this.log.warn.bind(this.log),
                error: this.log.error.bind(this.log),
            },
            adapterDir: this.settings.adapterDir,
            namespace: this.parentNamespace.replace('system.adapter.', '') as `${string}.${number}`,
        };
    }

    async #startDockerManager(forceRestartOfExistingContainer?: boolean): Promise<void> {
        if (this.#configurations.find(conf => conf.iobEnabled !== false)) {
            this.#dockerManager ||= new DockerManagerOfOwnContainers(
                { ...this.#managerOptions(), forceRestart: forceRestartOfExistingContainer },
                // The manager stops the containers of the disabled services before it starts the others
                [...this.#configurations, ...this.#disabledConfigurations],
            );

            await this.#dockerManager.isReady();
        }
    }

    /**
     * Stop the containers of disabled services when the instance runs no container at all.
     *
     * This happens when an adapter offers Docker as one option among others and the user selected
     * another one. The manager only lives for this check, so `getDockerManager()` stays null. It is
     * quiet, because a host without Docker is fine for an instance that does not use it.
     */
    async #stopDisabledContainers(): Promise<void> {
        const manager = new DockerManagerOfOwnContainers(
            { ...this.#managerOptions(), quiet: true },
            this.#disabledConfigurations,
        );
        try {
            await manager.isReady();
        } finally {
            await manager.destroy();
        }
    }

    /**
     * Stop the managed containers when the instance unloads
     *
     * Called by the PluginHandler of the js-controller, which awaits this method before the
     * adapter process terminates. Containers labeled with `iobStopOnUnload` are stopped here.
     *
     * Note that the host kills the adapter process `common.stopTimeout` ms (1000 by default) after
     * it requested the stop, so this must not take long - see the README on how to raise it for
     * adapters with slowly stopping containers.
     *
     * @returns always true, as there is nothing left to clean up afterwards
     */
    async destroy(): Promise<boolean> {
        if (this.#dockerManager) {
            try {
                await this.#dockerManager.destroy();
            } catch (e) {
                this.log.warn(`Cannot stop own containers on unload: ${e.message}`);
            }
            this.#dockerManager = null;
        }
        return true;
    }

    /**
     * Return the DockerManager object. This can be used to monitor containers
     */
    getDockerManager(): DockerManagerOfOwnContainers | null {
        return this.#dockerManager;
    }

    /**
     * This function will be called when the instance prepared all data to be copied to volume.
     * It should be only called if any container has a flag "iobWaitForReady"
     *
     * @returns Promise which will be resolved when all containers are ready (or immediate if no container has the flag
     */
    async instanceIsReady(forceRestartOfExistingContainer?: boolean): Promise<void> {
        await this.#startDockerManager(forceRestartOfExistingContainer);
    }
}
