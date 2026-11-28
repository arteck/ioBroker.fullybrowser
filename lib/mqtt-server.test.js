'use strict';
/* global describe, it, beforeEach, afterEach */

const { expect } = require('chai');
const net = require('node:net');
const MqttServer = require('./mqtt-server');

const KNOWN_IP = '192.168.1.50';

function createAdapterMock() {
    const timers = new Set();
    const adapter = {
        config: {
            mqttPort: 0, // random free port
            mqttTimeout: 3600,
            mqttConnErrorsAsInfo: true,
            mqttDoNotVerifyUserPw: true,
            mqttPublishedInfoDelay: 30,
        },
        fullysMQTT: { [KNOWN_IP]: { name: 'Tablet' } },
        logs: [],
        aliveCalls: [],
        onMqttAlive(ip, isAlive, msg) {
            adapter.aliveCalls.push({ ip, isAlive, msg });
        },
        onMqttInfo() {},
        onMqttEvent() {},
        isIpAddressValid: () => true,
        err2Str: e => (e instanceof Error ? e.message : String(e)),
        setTimeout(cb, ms) {
            const t = setTimeout(cb, ms);
            t.unref();
            timers.add(t);
            return t;
        },
        clearTimeout(t) {
            clearTimeout(t);
            timers.delete(t);
        },
        clearAllTimers() {
            for (const t of timers) {
                clearTimeout(t);
            }
            timers.clear();
        },
    };
    adapter.log = {};
    for (const level of ['silly', 'debug', 'info', 'warn', 'error']) {
        adapter.log[level] = msg => adapter.logs.push({ level, msg });
    }
    return adapter;
}

describe('MqttServer', () => {
    let adapter;
    let mqtt;

    beforeEach(() => {
        adapter = createAdapterMock();
        mqtt = new MqttServer(adapter);
    });

    afterEach(done => {
        adapter.clearAllTimers();
        mqtt.aedes.close(() => {
            if (mqtt.server.listening) {
                mqtt.server.close(() => done());
            } else {
                done();
            }
        });
    });

    describe('setIsAlive()', () => {
        for (const id of [null, undefined, '', 'unknown-client']) {
            it(`does not throw and creates no device for client id ${JSON.stringify(id)}`, () => {
                expect(() => mqtt.setIsAlive(id, false, 'test')).to.not.throw();
                expect(() => mqtt.setIsAlive(id, true, 'test')).to.not.throw();
                expect(mqtt.devices).to.deep.equal({});
                expect(adapter.aliveCalls).to.have.length(0);
            });
        }

        it('still updates a known device', () => {
            mqtt.devices['fully-1'] = { ip: KNOWN_IP };
            mqtt.setIsAlive('fully-1', true, 'test');
            expect(mqtt.devices['fully-1'].isActive).to.equal(true);
            expect(mqtt.devices['fully-1'].lastTimeActive).to.be.a('number');

            mqtt.setIsAlive('fully-1', false, 'test');
            expect(mqtt.devices['fully-1'].isActive).to.equal(false);
            expect(adapter.aliveCalls.map(c => c.isAlive)).to.deep.equal([true, false]);
        });
    });

    describe('aedes error events', () => {
        beforeEach(() => {
            mqtt.start();
        });

        for (const event of ['connectionError', 'clientError']) {
            it(`${event} with client.id = null does not throw`, () => {
                expect(() => mqtt.aedes.emit(event, { id: null }, new Error('Invalid header flag bits'))).to.not.throw();
                expect(mqtt.devices).to.deep.equal({});
            });

            it(`${event} with client = null does not throw`, () => {
                expect(() => mqtt.aedes.emit(event, null, new Error('boom'))).to.not.throw();
            });

            it(`${event} with unknown client id does not throw`, () => {
                expect(() => mqtt.aedes.emit(event, { id: 'unknown-client' }, new Error('boom'))).to.not.throw();
                expect(mqtt.devices).to.deep.equal({});
            });

            it(`${event} with known client id sets isActive = false`, () => {
                mqtt.devices['fully-1'] = { ip: KNOWN_IP, isActive: true };
                mqtt.aedes.emit(event, { id: 'fully-1' }, new Error('boom'));
                expect(mqtt.devices['fully-1'].isActive).to.equal(false);
                expect(adapter.aliveCalls).to.deep.include({ ip: KNOWN_IP, isAlive: false, msg: event === 'clientError' ? 'client error' : 'connection error' });
            });
        }

        it('clientDisconnect with unknown client id does not throw', () => {
            expect(() => mqtt.aedes.emit('clientDisconnect', { id: 'unknown-client' })).to.not.throw();
        });

        it('client event with id of an unconfigured IP does not throw', () => {
            mqtt.devices['fully-2'] = { ip: '10.0.0.99' }; // IP not in fullysMQTT
            expect(() => mqtt.aedes.emit('client', { id: 'fully-2' })).to.not.throw();
            expect(mqtt.devices['fully-2'].isActive).to.equal(true);
        });
    });

    describe('invalid TCP connection (reproduction of the crash)', () => {
        it('survives a client sending garbage instead of CONNECT', function (done) {
            this.timeout(5000);
            const uncaught = [];
            const onUncaught = e => uncaught.push(e);
            // mocha installs its own handler; collect additionally to report the actual error
            process.prependListener('uncaughtException', onUncaught);

            let connErrorSeen = false;
            mqtt.aedes.on('connectionError', () => {
                connErrorSeen = true;
            });

            mqtt.server.once('listening', () => {
                const { port } = mqtt.server.address();
                const socket = net.connect(port, '127.0.0.1', () => {
                    // PUBACK header with invalid flag bits -> "Invalid header flag bits, must be 0x0 for puback packet"
                    socket.write(Buffer.from([0x41, 0x02, 0x00, 0x01]));
                });
                socket.on('error', () => {});
                socket.on('close', () => {
                    setImmediate(() => {
                        process.removeListener('uncaughtException', onUncaught);
                        try {
                            expect(uncaught, String(uncaught[0]?.stack)).to.have.length(0);
                            expect(connErrorSeen, 'connectionError was emitted').to.equal(true);
                            expect(mqtt.devices).to.deep.equal({});
                            done();
                        } catch (e) {
                            done(e);
                        }
                    });
                });
            });
            mqtt.start();
        });
    });
});
