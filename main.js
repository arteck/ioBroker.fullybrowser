const utils = require('@iobroker/adapter-core');
const cmds = require('./lib/constants').cmds;
const cmdsSwitches = require('./lib/constants').cmdsSwitches;
const mqttEvents = require('./lib/constants').mqttEvents;
const _methods = require('./lib/methods');
const MqttServer = require('./lib/mqtt-server');
const RestApiFully = require('./lib/restApi');
/**
 * -------------------------------------------------------------------
 * ioBroker Fully Browser MQTT Adapter
 * -------------------------------------------------------------------
 */
class fullybrowserControll  extends utils.Adapter {
    constructor(options = {}) {
        super({
            ...options,
            name: 'fullybrowser'
        });
        this.err2Str = _methods.err2Str.bind(this);
        this.isEmpty = _methods.isEmpty.bind(this);
        this.wait = _methods.wait.bind(this);
        this.cleanDeviceName = _methods.cleanDeviceName.bind(this);
        this.getConfigValuePerKey = _methods.getConfigValuePerKey.bind(this);
        this.isIpAddressValid = _methods.isIpAddressValid.bind(this);

        this.restApi = new RestApiFully(this);

        this.fullysEnbl = {};
        this.fullysMQTT = {};
        this.fullysRESTApi = {};
        this.startMQTTServer = false;

        this.fullysDisbl = {};
        this.fullysAll = {};

        this.onMqttAlive_FirstCallPerDevice = {}; // key = ip, value = boolean
        this._requestInterval = 0;

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        try {
            this.setState('info.connection', {val: false, ack: true});

            if (await this.initConfig()) {
                this.log.debug(`Adapter settings successfully verified and initialized.`);
            } else {
                this.log.error(`Adapter settings initialization failed.  ---> Please check your adapter instance settings!`);
                return;
            }

            // all enabled
            for (const ip in this.fullysEnbl) {
                const res = await this.createFullyDeviceObjects(this.fullysEnbl[ip]);
                if (res) {
                    await this.subscribeStatesAsync(`${this.fullysEnbl[ip].id  }.Commands.*`);
                }
                if (this.fullysEnbl[ip].apiType === 'mqtt') {
                    this.startMQTTServer = true;
                }
                this.setState(`${this.fullysEnbl[ip].id  }.enabled`, {
                    val: true,
                    ack: true
                });
                this.setState(`${this.fullysEnbl[ip].id  }.apiType`, {
                    val: this.fullysEnbl[ip].apiType,
                    ack: true
                });
                this.setAliveStatus(this.fullysEnbl[ip].id, false);
            }

            // all disabled
            for (const ip in this.fullysDisbl) {
                if (await this.getObjectAsync(this.fullysAll[ip].id)) {
                    this.setState(`${this.fullysDisbl[ip].id  }.enabled`, {
                        val: false,
                        ack: true
                    });
                    this.setState(`${this.fullysDisbl[ip].id  }.apiType`, {
                        val: this.fullysDisbl[ip].apiType,
                        ack: true
                    });
                    this.setAliveStatus(this.fullysDisbl[ip].id, null);
                }
            }

            if (this.startMQTTServer) {
                this.mqtt_Server = new MqttServer(this);
                this.mqtt_Server.start();
            }

            this.restApi.startIntervall();

            this.deleteRemovedDeviceObjects();
        } catch (e) {
            this.log.error(this.err2Str(e));
            return;
        }
    }

    async onMqttAlive(ip, isAlive, msg) {
        try {
            if (!this.fullysEnbl[ip]) {
                this.log.warn(`onMqttAlive() - IP ${ip} not found in enabled devices.`);
                return;
            }
            const prevIsAlive = this.fullysEnbl[ip].isAlive;
            this.fullysEnbl[ip].isAlive = isAlive;

            // Has this function been called before for this device?
            const calledBefore = this.onMqttAlive_FirstCallPerDevice[ip] === true;
            this.onMqttAlive_FirstCallPerDevice[ip] = true;

            // if alive status changed or first call
            if ((!calledBefore && isAlive === true) || prevIsAlive !== isAlive) {
                this.setAliveStatus(this.fullysEnbl[ip].id, isAlive);

                if (this.config.messageMQTTAlive) {
                    if (isAlive) {
                        this.log.warn(`${this.fullysEnbl[ip].name} is connected (MQTT: ${msg})`);
                    } else {
                        this.log.warn(`${this.fullysEnbl[ip].name} is not alive! (MQTT: ${msg})`);
                    }
                }
            }

            this.setStateChanged('info.connection', { val: true, ack: true });
        } catch (e) {
            this.log.error(this.err2Str(e));
            return;
        }
    }

    async onMqttInfo(obj) {
        try {
            if (!this.fullysEnbl[obj.ip]) {
                this.log.warn(`onMqttInfo() - IP ${obj.ip} not found in enabled devices.`);
                return;
            }
            let valValue = 'value';
            let valType = '';

            for (const key in obj.infoObj) {
                const val = obj.infoObj[key];
                valType = typeof val;
                valValue = 'value';

                if (valType !== 'string' && valType !== 'boolean' && valType !== 'object' && valType !== 'number') {
                    this.log.warn(`[INFO] ${this.fullysEnbl[obj.ip].name}: Unknown type ${valType} of key '${key}' in info object`);
                    continue;
                }

                if (key === 'timestamp') {
                    valValue = 'value.time';
                }

                if (!this.fullysEnbl[obj.ip].mqttInfoKeys.includes(key)) {
                    this.fullysEnbl[obj.ip].mqttInfoKeys.push(key);

                    await this.setObjectNotExistsAsync(`${this.fullysEnbl[obj.ip].id}.Info.${key}`, {
                        type: 'state',
                        common: {
                            name: `Info: ${  key}`,
                            type: valType,
                            role: valValue,
                            read: true,
                            write: false
                        },
                        native: {}
                    });
                }
            }

            for (const key in obj.infoObj) {
                const newVal = typeof obj.infoObj[key] === 'object' ? JSON.stringify(obj.infoObj[key]) : obj.infoObj[key];

                if (this.config.mqttUpdateUnchangedObjects) {
                    this.setState(`${this.fullysEnbl[obj.ip].id}.Info.${key}`, { val: newVal, ack: true });
                } else {
                    this.setStateChanged(`${this.fullysEnbl[obj.ip].id}.Info.${key}`, { val: newVal, ack: true });
                }
            }

            this.aliveUpdate(this.fullysEnbl[obj.ip].id,true);

        } catch (e) {
            this.log.error(this.err2Str(e));
            return;
        }
    }

    aliveUpdate(dev, val) {
        this.setState(`${dev  }.lastInfoUpdate`, { val: Date.now(), ack: true });
        this.setAliveStatus(dev, val);
        if (!val && this.config.zeroBattery) {
            this.setState(`${dev  }.Info.batteryLevel`, { val: 0, ack: true });
        }
    }

    setAliveStatus(dev, val) {
        this.setState(`${dev}.alive`, { val: val, ack: true });
        this.setState(`${dev}.unreachable`, {
            val: val === null ? null : !val,
            ack: true
        });
    }

    async onMqttEvent(obj) {
        try {
            if (!this.fullysMQTT[obj.ip]) {
                this.log.warn(`onMqttEvent() - IP ${obj.ip} not found in MQTT devices.`);
                return;
            }
            this.log.debug(`[MQTT] \u{1F4E1} ${this.fullysMQTT[obj.ip].name} published event, topic: ${obj.topic}, cmd: ${obj.cmd}`);
            const pthEvent = `${this.fullysMQTT[obj.ip].id}.Events.${obj.cmd}`;
            if (!await this.getObjectAsync(pthEvent)) {
                this.log.debug(`[MQTT] ${this.fullysMQTT[obj.ip].name}: Event ${obj.cmd} received but state ${pthEvent} does not exist, so we create it first`);
                await this.setObjectNotExistsAsync(pthEvent, {
                    type: 'state',
                    common: {
                        name: `Event: ${  obj.cmd}`,
                        type: 'boolean',
                        role: 'switch',
                        read: true,
                        write: false
                    },
                    native: {}
                });
            }
            this.setState(pthEvent, {val: true, ack: true});
            this.setState(pthEvent, {val: false, ack: true});   // und zurück auf false

            const pthCmd = `${this.fullysMQTT[obj.ip].id  }.Commands`;
            const idx = this.getIndexFromConf(cmdsSwitches, ['mqttOn', 'mqttOff'], obj.cmd);
            if (idx !== -1) {
                const conf = cmdsSwitches[idx];
                const onOrOffCmd = obj.cmd === conf.mqttOn;
                for (const s of _methods.getSwitchAckStates(conf, onOrOffCmd, cmds)) {
                    await this.setStateAsync(`${pthCmd}.${s.id}`, {val: s.val, ack: true});
                }
            } else {
                const idx2 = this.getIndexFromConf(cmds, ['id'], obj.cmd);
                if (idx2 !== -1 && cmds[idx2].type === 'boolean') {
                    await this.setStateAsync(`${pthCmd}.${obj.cmd}`, {val: true, ack: true});

                } else {
                    this.log.silly(`[MQTT] ${this.fullysMQTT[obj.ip].name}: Event cmd ${obj.cmd} - no REST API command is existing, so skip confirmation with with ack:true`);
                }
            }
        } catch (e) {
            this.log.error(this.err2Str(e));
            return;
        }
    }

    async onStateChange(stateId, stateObj) {
        try {
            if (!stateObj) {
                return;
            }
            if (stateObj.ack) {
                return;
            }
            const idSplit = stateId.split('.');
            const deviceId = idSplit[2];
            const channel = idSplit[3];
            const cmd = idSplit[4];
            const pth = `${deviceId  }.${  channel}`;

            if (channel === 'Commands') {
                this.log.debug(`state ${stateId} changed: ${stateObj.val} (ack = ${stateObj.ack})`);
                const fully = this.getFullyByKey('id', deviceId);

                if (!fully) {
                    throw `Fully object for deviceId '${deviceId}' not found!`;
                }

                let cmdToSend = cmd;
                let switchConf;

                /****************
                 * Check if it is a switch state cmd, like 'screenSwitch'
                 ****************/
                const idxSw = this.getIndexFromConf(cmdsSwitches, ['id'], cmd);

                if (idxSw !== -1) {
                    switchConf = cmdsSwitches[idxSw];
                    cmdToSend = stateObj.val ? switchConf.cmdOn : switchConf.cmdOff;
                }

                if (!cmdToSend) {
                    throw `onStateChange() - ${stateId}: fullyCmd could not be determined!`;
                }

                const sendCommand = await this.restApi.sendCmd(fully, cmdToSend, stateObj.val);

                if (sendCommand) {
                    if (this.config.restCommandLogAsDebug) {
                        this.log.debug(`\u{1F5F8} ${fully.name}: Command ${cmd} successfully set to ${stateObj.val}`);
                    } else {
                        this.log.info(`\u{1F5F8} ${fully.name}: Command ${cmd} successfully set to ${stateObj.val}`);
                    }

                    if (switchConf !== undefined) {
                        // cmd is the switch state id (e.g. 'screenSwitch'), so use the written value
                        for (const s of _methods.getSwitchAckStates(switchConf, !!stateObj.val, cmds)) {
                            await this.setStateAsync(`${pth}.${s.id}`, { val: s.val, ack: true });
                        }

                    } else {
                        if (typeof stateObj.val === 'boolean') {
                            const idx = this.getIndexFromConf(cmds, ['id'], cmd);
                            if (idx !== -1) {
                                if (cmds[idx].type === 'boolean') {
                                    await this.setStateAsync(stateId, {val: true, ack: true});
                                } else {
                                    this.log.warn(`${fully.name}: ${stateId} - val: ${stateObj.val} is boolean, but cmd ${cmd} is not defined in CONF`);
                                    await this.setStateAsync(stateId, {val: stateObj.val, ack: true});
                                }
                            } else {
                                this.log.warn(`${fully.name}: ${stateId} - val: ${stateObj.val}, cmd ${cmd} is not defined in CONF`);
                            }
                        } else {
                            await this.setStateAsync(stateId, {val: stateObj.val, ack: true});
                        }
                    }
                } else {
                    this.log.debug(`${fully.name}: restApiSendCmd() was not successful (${stateId})`);
                }
            }
        } catch (e) {
            this.log.error(this.err2Str(e));
            return;
        }
    }

    getFullyByKey(keyId, value) {
        for (const ip in this.fullysEnbl) {
            if (keyId in this.fullysEnbl[ip]) {
                if (this.fullysEnbl[ip][keyId] === value) {
                    return this.fullysEnbl[ip];
                }
            }
        }
        return false;
    }

    getIndexFromConf(config, keys, cmd) {
        try {
            let index = -1;
            for (const key of keys) {
                index = config.findIndex((x) => x[key] === cmd);
                if (index !== -1) {
                    break;
                }
            }
            return index;
        } catch (e) {
            this.log.error(this.err2Str(e));
            return -1;
        }
    }

    async onUnload(callback) {
        try {
            if (this._requestInterval) {
                this.clearInterval(this._requestInterval);
            }

            if (this.fullysAll) {
                for (const ip in this.fullysAll) {
                    if (await this.getObjectAsync(this.fullysAll[ip].id)) {
                        this.setAliveStatus(this.fullysAll[ip].id, null);
                    }
                }
            }
            if (this.mqtt_Server) {
                for (const clientId in this.mqtt_Server.devices) {
                    if (this.mqtt_Server.devices[clientId].timeoutNoUpdate) {
                        this.clearTimeout(this.mqtt_Server.devices[clientId].timeoutNoUpdate);
                    }
                }
            }
            if (this.mqtt_Server) {
                this.mqtt_Server.terminate();
            }
            callback();
        } catch (e) {
            callback();
        }
    }

    async initConfig() {
        try {
            if (this.isEmpty(this.config.mqttPort) || this.config.mqttPort < 1 || this.config.mqttPort > 65535) {
                this.log.warn(`Adapter instance settings: MQTT Port ${this.config.mqttPort} is not allowed, set to default of 1886`);
                this.config.mqttPort = 1886;
            }
            if (this.isEmpty(this.config.mqttPublishedInfoDelay) || this.config.mqttPublishedInfoDelay < 2 || this.config.mqttPublishedInfoDelay > 120) {
                this.log.warn(`Adapter instance settings: MQTT Publish Info Delay of ${this.config.mqttPublishedInfoDelay}s is not allowed, set to default of 30s`);
                this.config.mqttPublishedInfoDelay = 30;
            }
            if (this.isEmpty(this.config.restTimeout) || this.config.restTimeout < 500 || this.config.restTimeout > 15000) {
                this.log.warn(`Adapter instance settings: REST API timeout of ${this.config.restTimeout} ms is not allowed, set to default of 6000ms`);
                this.config.restTimeout = 6000;
            }
            if (this.isEmpty(this.config.restIntervall) || this.config.restIntervall < 10000 || this.config.restIntervall > 99999999) {
                this.log.warn(`Adapter instance settings: REST API timeout of ${this.config.restIntervall} ms is not allowed, set to default of 10000ms`);
                this.config.restIntervall = 10000;
            }
            if (this.isEmpty(this.config.tableDevices)) {
                this.log.error(`No Fully devices defined in adapter instance settings!`);
                return false;
            }
            const deviceIds = [];
            const deviceIPs = [];

            for (let i = 0; i < this.config.tableDevices.length; i++) {
                const lpDevice = this.config.tableDevices[i];
                const finalDevice = {
                    name: '',
                    id: '',
                    ip: '',
                    enabled: false,
                    mqttInfoObjectsCreated: false,
                    mqttInfoKeys: [],
                    restProtocol: 'http',
                    restPort: 0,
                    restPassword: '',
                    lastSeen: 0,
                    isAlive: false,
                    apiType: '',
                    chatid: '',
                    telegramInstance: ''
                };
                const validHostname = typeof lpDevice.ip === 'string' &&
                    /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(lpDevice.ip);

                if (!this.isIpAddressValid(lpDevice.ip) &&
                    !(lpDevice.apiType === 'restapi' && validHostname)) {
                    this.log.error(`Device "${lpDevice.name || '?'}": Provided IP address or hostname "${lpDevice.ip}" is not valid!`);
                    return false;
                }
                if (this.isEmpty(lpDevice.name)) {
                    this.log.error(`Provided device name "${lpDevice.name}" is empty!`);
                    return false;
                }

                finalDevice.name = lpDevice.name.trim();
                finalDevice.id = this.cleanDeviceName(lpDevice.name);

                if (finalDevice.id.length < 1) {
                    this.log.error(`Provided device name "${lpDevice.name}" is too short and/or has invalid characters!`);
                    return false;
                }

                if (lpDevice.apiType !== 'mqtt' && lpDevice.apiType !== 'restapi') {
                    this.log.warn(`${finalDevice.name}: apiType is empty, set to mqtt as default.`);
                    finalDevice.apiType = 'mqtt';
                } else {
                    finalDevice.apiType = lpDevice.apiType;
                }

                if (deviceIds.includes(finalDevice.id)) {
                    this.log.error(`Device "${finalDevice.name}" -> id:"${finalDevice.id}" is used for more than once device.`);
                    return false;
                } 
                    deviceIds.push(finalDevice.id);
                

                if (lpDevice.restProtocol !== 'http' && lpDevice.restProtocol !== 'https') {
                    this.log.warn(`${finalDevice.name}: REST API Protocol is empty, set to http as default.`);
                    finalDevice.restProtocol = 'http';
                } else {
                    finalDevice.restProtocol = lpDevice.restProtocol;
                }
                if (deviceIPs.includes(lpDevice.ip)) {
                    this.log.error(`Device "${finalDevice.name}" -> IP:"${lpDevice.ip}" is used for more than once device.`);
                    return false;
                } 
                    deviceIPs.push(lpDevice.ip);
                    finalDevice.ip = lpDevice.ip;
                
                if (isNaN(lpDevice.restPort) || lpDevice.restPort < 0 || lpDevice.restPort > 65535) {
                    this.log.error(`Adapter config Fully port number ${lpDevice.restPort} is not valid, should be >= 0 and < 65536.`);
                    return false;
                } 
                    finalDevice.restPort = Math.round(lpDevice.restPort);
                
                if (this.isEmpty(lpDevice.restPassword)) {
                    this.log.error(`Remote Admin (REST API) Password must not be empty!`);
                    return false;
                } 
                    finalDevice.restPassword = lpDevice.restPassword;
                

                finalDevice.chatid = lpDevice.chatid;
                finalDevice.telegramInstance = lpDevice.telegramInstance;

                finalDevice.enabled = !!lpDevice.enabled;

                const logConfig = {
                    ...finalDevice
                };

                logConfig.restPassword = '(hidden)';
                this.log.debug(`Final Config: ${JSON.stringify(logConfig)}`);
                this.fullysAll[finalDevice.ip] = finalDevice;

                if (lpDevice.enabled) {
                    this.fullysEnbl[finalDevice.ip] = finalDevice;

                    if (finalDevice.apiType === 'mqtt') {
                        this.fullysMQTT[finalDevice.ip] = finalDevice;
                    } else {
                        this.fullysRESTApi[finalDevice.ip] = finalDevice;
                    }

                    this.log.info(`\u{1F5F8} ${finalDevice.name} (${finalDevice.ip}): Config successfully verified.`);
                } else {
                    this.fullysDisbl[finalDevice.ip] = finalDevice;
                    this.log.info(`${finalDevice.name} (${finalDevice.ip}) is not enabled in settings, so it will not be used by adapter.`);
                }


            }
            if (Object.keys(this.fullysEnbl).length === 0) {
                this.log.error(`No active devices with correct configuration found.`);
                return false;
            }
            return true;
        } catch (e) {
            this.log.error(this.err2Str(e));
            return false;
        }
    }

    async createFullyDeviceObjects(device) {
        try {
            await this.setObjectNotExistsAsync(device.id, {
                type: 'device',
                common: {
                    name: device.name,
                    statusStates: {
                        onlineId: `${this.namespace}.${device.id}.alive`
                    }
                },
                native: {}
            });
            await this.setObjectNotExistsAsync(`${device.id  }.Info`, {
                type: 'channel',
                common: {
                    name: 'Device Information'
                },
                native: {}
            });
            await this.setObjectNotExistsAsync(`${device.id  }.alive`, {
                type: 'state',
                common: {
                    name: 'Is Fully alive?',
                    desc: 'If Fully Browser is alive or not',
                    type: 'boolean',
                    role: 'indicator.reachable',
                    read: true,
                    write: false
                },
                native: {}
            });
            await this.setObjectNotExistsAsync(`${device.id  }.unreachable`, {
                type: 'state',
                common: {
                    name: 'Is Fully unreachable?',
                    desc: 'If Fully Browser is unreachable',
                    type: 'boolean',
                    role: 'indicator.maintenance.unreach',
                    read: true,
                    write: false
                },
                native: {}
            });
            await this.setObjectNotExistsAsync(`${device.id  }.lastInfoUpdate`, {
                type: 'state',
                common: {
                    name: 'Last information update',
                    desc: 'Date/time of last information update from Fully Browser',
                    type: 'number',
                    role: 'value.time',
                    read: true,
                    write: false
                },
                native: {}
            });
            await this.setObjectNotExistsAsync(`${device.id  }.enabled`, {
                type: 'state',
                common: {
                    name: 'Is device enabled in adapter settings?',
                    desc: 'If this device is enabled in the adapter settings',
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false
                },
                native: {}
            });
            await this.setObjectNotExistsAsync(`${device.id  }.apiType`, {
                type: 'state',
                common: {
                    name: 'Which ApiType is selected for request?',
                    type: 'string',
                    role: 'value',
                    read: true,
                    write: false
                },
                native: {}
            });

            await this.setObjectNotExistsAsync(`${device.id  }.Commands`, {
                type: 'channel',
                common: {
                    name: 'Commands'
                },
                native: {}
            });

            const allCommands = cmds.concat(cmdsSwitches);
            let defa = '';

            for (const cmdObj of allCommands) {
                let lpRole = '';
                let comm = '';

                switch (cmdObj.type) {
                    case 'boolean':
                        lpRole = 'button';
                        defa = false;
                        if (cmdObj.cmdOn) {
                            if (cmdObj.cmdOn.length > 0 && cmdObj.cmdOff.length > 0) {
                                lpRole = 'switch';
                            }
                        }
                        break;
                    case 'string':
                        lpRole = 'text';
                        defa = '';
                        break;
                    case 'number':
                        lpRole = 'value';
                        defa = 0;
                        break;
                    default:
                        lpRole = 'value';
                }


                if (cmdObj.name.includes('rooted')) {
                    comm = 'Root Device : ';
                }

                await this.setObjectNotExistsAsync(`${device.id  }.Commands.${  cmdObj.id}`, {
                    type: 'state',
                    common: {
                        name: comm + cmdObj.name,
                        type: cmdObj.type,
                        role: lpRole,
                        read: true,
                        write: true,
                        def: defa
                    },
                    native: {}
                });
            }

            if (device.apiType === 'mqtt') {
                await this.setObjectNotExistsAsync(`${device.id  }.Events`, {
                    type: 'channel',
                    common: {
                        name: 'MQTT Events'
                    },
                    native: {}
                });

                if (this.config.mqttCreateDefaultEventObjects) {
                    for (const event of mqttEvents) {
                        await this.setObjectNotExistsAsync(`${device.id  }.Events.${  event}`, {
                            type: 'state',
                            common: {
                                name: `Event: ${  event}`,
                                type: 'boolean',
                                role: 'switch',
                                read: true,
                                write: false
                            },
                            native: {}
                        });
                    }
                }
            }

            return true;
        } catch (e) {
            this.log.error(this.err2Str(e));
            return false;
        }
    }

    async deleteRemovedDeviceObjects() {
        try {
            const adapterObjectsIds = Object.keys(await this.getAdapterObjectsAsync());
            const allObjectDeviceIds = [];
            for (const objectId of adapterObjectsIds) {
                const deviceId = objectId.split('.')[2];
                if (['info'].includes(deviceId)) {
                    this.log.silly(`Cleanup: Ignore non device related state ${objectId}.`);
                } else {
                    if (!allObjectDeviceIds.includes(deviceId)) {
                        allObjectDeviceIds.push(deviceId);
                    }
                }
            }
            const allConfigDeviceIds = [];
            for (const ip in this.fullysAll) {
                allConfigDeviceIds.push(this.fullysAll[ip].id);
            }
            for (const id of allObjectDeviceIds) {
                if (!allConfigDeviceIds.includes(id)) {
                    await this.delObjectAsync(id, {
                        recursive: true
                    });
                    this.log.info(`Cleanup: Deleted no longer defined device objects of '${id}'.`);
                }
            }
        } catch (e) {
            this.log.error(this.err2Str(e));
            return;
        }
    }
}

if (module.parent) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    module.exports = (options) => new fullybrowserControll(options);
} else {
    // otherwise start the instance directly
    new fullybrowserControll();
}
