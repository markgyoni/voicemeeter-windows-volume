/**
 * main entry point for voicemeeter-windows-volume
 */

// imports *********************************************************************

import net from 'net';
import os from 'os';

// local
import { systray, setupPersistantSystray } from './lib/persistantSysTray';
import { startAudioSync } from './lib/managers/audioSyncManager';
import { getVoicemeeterConnection } from './lib/managers/audioSyncManager';
import { getTrayApp } from './trayApp';
import { defaults } from './defaultSettings';
import { getSystemColor } from './lib/util';

const settingsPath = `${__dirname}/settings.json`;

// handle app exit *************************************************************

const exitHandler = (options, exitCode) => {
    if (options.cleanup) {
        let vm = getVoicemeeterConnection();
        vm && vm.disconnect();
        vm = null;
        systray && systray.kill(false);
        console.log('clean exit');
    }
    if (exitCode) console.log('Exit Code:', exitCode);
    if (options.exit) process.exit();
};
// do something when app is closing
process.on('exit', exitHandler.bind(null, { cleanup: true }));
// catches ctrl+c event
process.on('SIGINT', exitHandler.bind(null, { exit: true }));
// catches "kill pid" (for example: nodemon restart)
process.on('SIGUSR1', exitHandler.bind(null, { exit: true }));
process.on('SIGUSR2', exitHandler.bind(null, { exit: true }));
// log unexpected errors instead of quitting, so one bad event (a device
// change, a Voicemeeter restart) doesn't take the tray app down with it
process.on('uncaughtException', (error) => {
    console.log('Unexpected error:', error);
});
process.on('unhandledRejection', (error) => {
    console.log('Unhandled promise rejection:', error);
});

// initialize the tray app *****************************************************

// only one instance per user: the second one finds the pipe taken and exits
const instanceLock = net.createServer();
instanceLock.on('error', () => {
    console.log('Voicemeeter Windows Volume is already running');
    process.exit(0);
});
instanceLock.listen(`\\\\.\\pipe\\voicemeeter-windows-volume-${os.userInfo().username}`, start);

function start() {
    console.log('Voicemeeter Windows Volume started, Process ID: ', process.pid);
    setupPersistantSystray({
        trayApp: getTrayApp('default'),
        defaults,
        settingsPath,
        onReady: () => {
            console.log('Starting audio synchronization');
            startAudioSync();
        },
    });
}
