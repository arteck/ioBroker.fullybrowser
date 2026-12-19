'use strict';
/* global describe, it */

const { expect } = require('chai');
const { getSwitchAckStates } = require('./methods');
const { cmds, cmdsSwitches } = require('./constants');

const conf = id => cmdsSwitches.find(c => c.id === id);
const cmdIds = new Set(cmds.map(c => c.id));
const switchIds = new Set(cmdsSwitches.map(c => c.id));

describe('getSwitchAckStates()', () => {
    it('confirms motionDetectionSwitch itself, not the non-existing state motionDetection', () => {
        expect(getSwitchAckStates(conf('motionDetectionSwitch'), true, cmds))
            .to.deep.equal([{ id: 'motionDetectionSwitch', val: true }]);
        expect(getSwitchAckStates(conf('motionDetectionSwitch'), false, cmds))
            .to.deep.equal([{ id: 'motionDetectionSwitch', val: false }]);
    });

    it('confirms the switch with the actual value and sets cmdOn/cmdOff buttons accordingly', () => {
        expect(getSwitchAckStates(conf('screenSwitch'), true, cmds)).to.deep.equal([
            { id: 'screenSwitch', val: true },
            { id: 'screenOn', val: true },
            { id: 'screenOff', val: false },
        ]);
        expect(getSwitchAckStates(conf('screenSwitch'), false, cmds)).to.deep.equal([
            { id: 'screenSwitch', val: false },
            { id: 'screenOn', val: false },
            { id: 'screenOff', val: true },
        ]);
    });

    for (const sw of cmdsSwitches) {
        it(`only returns existing Commands states for ${sw.id}`, () => {
            for (const val of [true, false]) {
                const result = getSwitchAckStates(sw, val, cmds);
                expect(result[0]).to.deep.equal({ id: sw.id, val });
                for (const s of result) {
                    expect(cmdIds.has(s.id) || switchIds.has(s.id), `${s.id} is no Commands state`).to.equal(true);
                }
            }
        });
    }
});
