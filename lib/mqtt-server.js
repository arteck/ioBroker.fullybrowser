'use strict';

const Aedes = require('aedes');
const net =  require('node:net');
const { registerUsedResource } = require('./usedResources');

/**
 *
 */
class MqttServer {
    /**
     *
     * @param adapter
     */
    constructor(adapter) {

        this.port = -1;
        this.notAuthorizedClients = [];
        this.adapter = adapter;
        this.aedes = new Aedes();
        this.server = net.createServer(this.aedes.handle);

        this.devices = {}; // key = MQTT Client ID, property: IMqttDevice
    }
    /**
     *
     */
    start() {
        try {
            this.port = this.adapter.config.mqttPort;

            this.server.listen(this.port, () => {
                this.adapter.log.info(`\u{1F680} MQTT Server started and is listening on port ${this.port}.`);
                registerUsedResource(this.adapter, 'tcpPort', { port: this.port }).catch(() => {});
            });

            this.aedes.authenticate = (client, username, password, callback) => {
                try {
                    if (this.notAuthorizedClients.includes(client.id)) {
                        callback(null, false);
                        return;
                    }

                    // Create device entry with id as key, if not yet existing
                    if (!this.devices[client.id]) {
                        this.devices[client.id] = {};
                    }

                    /**
                     * Get IP
                     * This rather complicated way is needed, see https://github.com/moscajs/aedes/issues/186
                     * Not sure if this always works, but client.req was undefined in my test - which is suggested in https://github.com/moscajs/aedes/issues/527
                     */
                    let ip = undefined;

                    if (client.conn && 'remoteAddress' in client.conn && typeof client.conn.remoteAddress === 'string') {
                        const ipSource = client.conn.remoteAddress; // like: ::ffff:192.168.1.213
                        this.adapter.log.debug(`[MQTT] client.conn.remoteAddress = "${ipSource}" - ${client.id}`);

                        ip = ipSource.substring(ipSource.lastIndexOf(':') + 1);

                        if (!this.adapter.isIpAddressValid(ip)) {
                            ip = undefined;
                        }
                    }

                    if (ip && !Object.keys(this.adapter.fullysMQTT).includes(ip)) {
                        this.adapter.log.info(`[MQTT] Client ${client.id} not authorized: ${ip} is not an active Fully MQTT device IP per adapter settings.`);
                        this.notAuthorizedClients.push(client.id);
                        callback(null, false);
                        return;
                    }

                    const ipMsg = ip ? `${this.adapter.fullysMQTT[ip].name} (${ip})` : `${client.id} (IP unknown)`;
                    this.adapter.log.debug(`[MQTT] Client ${ipMsg} trys to authenticate...`);

                    if (ip) {
                        this.devices[client.id].ip = ip;
                    }

                    if (!this.adapter.config.mqttDoNotVerifyUserPw) {
                        if (username !== this.adapter.config.mqttUser) {
                            this.adapter.log.warn(`MQTT Client ${ipMsg} Authorization rejected: received user name '${username}' does not match '${this.adapter.config.mqttUser}' in adapter settings.`);
                            callback(null, false);
                            return;
                        }
                        if (password.toString() !== this.adapter.config.mqttPassword) {
                            this.adapter.log.warn(`MQTT Client ${ipMsg} Authorization rejected: received password does not match with password in adapter settings.`);
                            callback(null, false);
                            return;
                        }
                    }

                    this.adapter.log.info(`\u{1F511} MQTT Client ${ipMsg} successfully authenticated.`);
                    callback(null, true);
                } catch (e) {
                    this.adapter.log.error(this.adapter.err2Str(e));
                    callback(null, false);
                }
            };

            this.aedes.on('client', (client) => {
                try {
                    if (!client?.id) {
                        return;
                    }

                    if (!this.devices[client.id]) {
                        this.devices[client.id] = {};
                    }

                    const ip = this.devices[client.id].ip;
                    const ipMsg = ip ? `${this.getDeviceName(ip)} (${ip})` : `${client.id} (IP unknown)`;
                    this.adapter.log.debug(`[MQTT] Client ${ipMsg} connected to broker ${this.aedes.id}`);
                    this.adapter.log.info(`\u{1F517} MQTT Client ${ipMsg} successfully connected.`);
                    this.setIsAlive(client.id, true, 'client connected');
                    this.scheduleCheckIfStillActive(client.id);
                } catch (e) {
                    this.adapter.log.error(this.adapter.err2Str(e));
                    return;
                }
            });

            this.aedes.on('publish', (packet, client) => {
                try {
                    if (!client?.id || !packet) {
                        return;
                    }

                    if (!this.devices[client.id]) {
                        this.devices[client.id] = {};
                    }
                    this.setIsAlive(client.id, true, 'client published message');
                    if (packet.qos !== 1) {
                        return;
                    }
                    if (packet.retain) {
                        const info = JSON.parse(packet.payload.toString());
                        if (!('startUrl' in info) && !('ip4' in info)) {
                            this.adapter.log.error(`[MQTT] Packet rejected: ${info.ip4} - Info packet expected, but ip4 and startUrl is not defined in packet. ${info.deviceId}`);
                            return;
                        }
                        const ip = info.ip4;
                        if (!Object.keys(this.adapter.fullysMQTT).includes(ip)) {
                            this.adapter.log.error(`[MQTT] Packet rejected: IP ${ip} is not allowed per adapter settings. ${client.id}`);
                            return;
                        }
                        const devMsg = `${this.adapter.fullysMQTT[ip].name} (${ip})`;
                        this.devices[client.id].ip = ip;

                        const prevTime = this.devices[client.id].previousInfoPublishTime;
                        const limit = this.adapter.config.mqttPublishedInfoDelay * 1000; // milliseconds
                        if (prevTime && prevTime !== 0) {
                            if (Date.now() - prevTime < limit) {
                                const diffMs = Date.now() - prevTime;
                                this.adapter.log.silly(`[MQTT] ${devMsg} Packet rejected: Last packet came in ${diffMs}ms (${Math.round(diffMs / 1000)}s) ago...`);
                                return;
                            }
                        }
                        this.devices[client.id].previousInfoPublishTime = Date.now();
                        if (!this.devices[client.id].mqttFirstReceived) {
                            this.adapter.log.debug(`[MQTT] Client ${client.id} = ${this.adapter.fullysMQTT[ip].name} = ${ip}`);
                            this.devices[client.id].mqttFirstReceived = true;
                        }

                        const result = {
                            clientId: client.id,
                            ip: ip,
                            topic: packet.topic,
                            infoObj: info
                        };

                        this.adapter.onMqttInfo(result);

                    } else if (!packet.retain) {
                        /**
                         * Event coming in...
                         * Per fully documentation: Events will be published as fully/event/[eventId]/[deviceId] topic (non-retaining, QOS=1).
                         */
                        // {"deviceId":"xxxxxxxx-xxxxxxxx","event":"screenOn"}
                        // NOTE: Device ID is different to client id, we actually disregard deviceId
                        const msg = JSON.parse(packet.payload.toString());

                        if (!('event' in msg)) {
                            this.adapter.log.error(`[MQTT] Packet rejected: Event packet expected, but event is not defined in packet. ${client.id}`);
                            return;
                        }
                        if (msg.event === 'mqttConnected') {
                            this.adapter.log.silly(`[MQTT] Client Publish Event: Disregard mqttConnected event - ${msg.deviceId}`);
                            return;
                        }
                        if (!this.devices[client.id]) {
                            this.adapter.log.info(`[MQTT] Client Publish Event: Device ID and according IP not yet seen thru "Publish Info"`);
                            this.adapter.log.info(`[MQTT] We wait until first info is published. ${msg.deviceId}`);
                            return;
                        }
                        const ip = this.devices[client.id].ip ? this.devices[client.id].ip : '';
                        if (ip === '' || typeof ip !== 'string') {
                            this.adapter.log.debug(`[MQTT] Client Publish Event: IP address could not be determined. - Client ID: ${client.id}`);
                            this.adapter.log.debug(`[MQTT] Please be patient until first MQTT info packet coming in (takes up to 1 minute)`);
                            return;
                        }
                        const result = {
                            clientId: client.id,
                            ip,
                            topic: packet.topic,
                            cmd: msg.event
                        };
                        if (!this.devices[client.id].mqttFirstReceived) {
                            this.adapter.log.info(`[MQTT] \u{1F517} Client ${client.id} = ${this.getDeviceName(ip)} (${ip})`);
                            this.devices[client.id].mqttFirstReceived = true;
                        }
                        this.adapter.onMqttEvent(result);
                    } else {
                        return;
                    }
                } catch (e) {
                    this.adapter.log.error(this.adapter.err2Str(e));
                    return;
                }
            });
            this.aedes.on('clientDisconnect', (client) => {
                try {
                    if (!client) {
                        return;
                    }
                    const logMsgName = this.getClientLogName(client);
                    if (this.adapter.config.mqttConnErrorsAsInfo) {
                        this.adapter.log.info(`MQTT Client ${logMsgName} disconnected.`);
                    } else {
                        this.adapter.log.error(`[MQTT] Client ${logMsgName} disconnected.`);
                    }
                    this.setIsAlive(client.id, false, 'client disconnected');
                } catch (e) {
                    this.adapter.log.error(this.adapter.err2Str(e));
                }
            });
            this.aedes.on('clientError', (client, e) => {
                this.onClientError(client, e, 'Client error', 'client error');
            });
            this.aedes.on('connectionError', (client, e) => {
                // Raised before a valid CONNECT packet was received, so client.id is usually null
                this.onClientError(client, e, 'Connection error', 'connection error');
            });
            this.server.on('error', (e) => {
                if (e instanceof Error && e.message.startsWith('listen EADDRINUSE')) {
                    this.adapter.log.debug(`[MQTT] Cannot start server - ${e.message}`);
                    this.adapter.log.error(`[MQTT]\u{1F525} Cannot start server - Port ${this.port} is already in use. Try a different port!`);
                } else {
                    this.adapter.log.error(`[MQTT]\u{1F525} Cannot start server - ${e.message}`);
                }
                this.terminate();
            });
        } catch (e) {
            this.adapter.log.error(this.adapter.err2Str(e));
            return;
        }
    }

    /**
     * Returns the configured name of a Fully device, or the IP if it is not (or no longer) configured.
     *
     * @param ip IP address of the device
     */
    getDeviceName(ip) {
        return this.adapter.fullysMQTT?.[ip]?.name ?? ip;
    }

    /**
     * Name for log messages: device name if the IP of the client is known, otherwise the client ID.
     *
     * @param client aedes client, may be null or without id
     */
    getClientLogName(client) {
        const clientId = client?.id;
        const ip = clientId ? this.devices[clientId]?.ip : undefined;
        if (ip) {
            return this.getDeviceName(ip);
        }
        if (clientId) {
            return clientId;
        }
        const remote = client?.conn?.remoteAddress;
        return remote ? `unknown client (${remote})` : 'unknown client';
    }

    /**
     * Common handler for aedes 'clientError' and 'connectionError'.
     * Must never throw: an exception here is uncaught and stops the adapter.
     *
     * @param client aedes client, may be null or without id
     * @param e error
     * @param label text for log messages
     * @param aliveMsg reason passed to setIsAlive()
     */
    onClientError(client, e, label, aliveMsg) {
        try {
            const clientId = client?.id;
            if (clientId && this.notAuthorizedClients.includes(clientId)) {
                return;
            }
            const logMsgName = this.getClientLogName(client);
            const errMsg = e?.message ?? String(e);
            if (this.adapter.config.mqttConnErrorsAsInfo) {
                this.adapter.log.info(`[MQTT] ${logMsgName}: ${label} - ${errMsg}`);
            } else {
                this.adapter.log.error(`[MQTT]\u{1F525} ${logMsgName}: ${label} - ${errMsg}`);
            }
            this.adapter.log.debug(`[MQTT]\u{1F525} ${logMsgName}: ${label} - stack: ${e?.stack}`);
            this.setIsAlive(clientId, false, aliveMsg);
        } catch (err) {
            this.adapter.log.error(this.adapter.err2Str(err));
        }
    }

    /**
     *
     * @param clientId
     * @param isAlive
     * @param msg
     */
    setIsAlive(clientId, isAlive, msg) {
        const device = clientId ? this.devices[clientId] : undefined;
        if (!device) {
            // e.g. connectionError before CONNECT (client.id = null) or a client that never authenticated
            this.adapter.log.debug(`[MQTT] isAlive change to ${isAlive} ignored (${msg}): no known device for client ID '${clientId}'.`);
            return;
        }

        if (isAlive) {
            device.lastTimeActive = Date.now();
        }
        device.isActive = isAlive;

        const ip = device.ip;
        if (ip) {
            // Call Adapter function onMqttAliveChange()
            this.adapter.onMqttAlive(ip, isAlive, msg);
            if (isAlive) {
                this.scheduleCheckIfStillActive(clientId); // restart timer
            } else {
                // clear timer
                if (device.timeoutNoUpdate) {
                    this.adapter.clearTimeout(device.timeoutNoUpdate);
                }
            }
        } else {
            this.adapter.log.debug(`[MQTT] isAlive changed to ${isAlive}, but IP of client ${clientId} is still unknown.`);
        }
    }

    /**
     *
     * @param clientId
     */
    async scheduleCheckIfStillActive(clientId) {
        try {
            if (!clientId) {
                return;
            }
            if (!this.devices[clientId]) {
                this.devices[clientId] = {};
            }

            const ip = this.devices[clientId].ip;
            const ipMsg = ip ? `${this.getDeviceName(ip)} (${ip})` : `${clientId} (IP unknown)`;

            if (this.devices[clientId].timeoutNoUpdate) {
                this.adapter.clearTimeout(this.devices[clientId].timeoutNoUpdate);
            }


            const interval = this.adapter.config.mqttTimeout * 1000;

            this.devices[clientId].timeoutNoUpdate = this.adapter.setTimeout(async () => {
                try {
                    const lastTimeActive = this.devices[clientId]?.lastTimeActive;
                    if (!lastTimeActive) {
                        return;
                    }
                    const diff = Date.now() - lastTimeActive;
                    if (diff > interval ) {
                        this.adapter.log.debug(`[MQTT] ${ipMsg} NOT ALIVE - last contact ${Math.round(diff / 1000)}s (${diff}ms) ago`);
                        this.setIsAlive(clientId, false, `client did not send message for more than ${  this.adapter.config.mqttTimeout  } seconds`);
                    } else {
                        this.adapter.log.warn(`[MQTT] ${ipMsg} This should never happen: scheduleCheckIfStillActive() timeout, and last contact was less than ${this.adapter.config.mqttTimeout} sec ago.`);
                        this.adapter.log.warn(`[MQTT] ${ipMsg} is alive - last contact ${Math.round(diff / 1000)}s (${diff}ms) ago`);
                        this.setIsAlive(clientId, true, `alive check is successful (last contact: ${Math.round(diff / 1000)}s ago)`);
                    }
                    this.scheduleCheckIfStillActive(clientId);
                } catch (e) {
                    this.adapter.log.error(this.adapter.err2Str(e));
                    return;
                }
            }, interval);
        } catch (e) {
            this.adapter.log.error(this.adapter.err2Str(e));
            return;
        }
    }
    /**
     *
     */
    terminate() {
        this.adapter.log.info(`[MQTT] Disconnect all clients and close server`);
        for (const clientId in this.devices) {
            if (this.devices[clientId].timeoutNoUpdate) {
                this.adapter.clearTimeout(this.devices[clientId].timeoutNoUpdate);
            }
            this.setIsAlive(clientId, false, 'MQTT server was terminated');
        }
        if (this.aedes) {
            this.aedes.close(() => {
                this.adapter.log.debug('[MQTT] aedes.close() succeeded');
                if (this.server) {
                    this.server.close(() => {
                        this.adapter.log.debug('[MQTT] server.close() succeeded');
                    });
                }
            });
        } else if (this.server) {
            this.server.close(() => {
                this.adapter.log.debug('[MQTT] server.close() succeeded');
            });
        }
    }
}

module.exports = MqttServer;

