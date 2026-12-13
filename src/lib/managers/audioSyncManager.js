import { waitForProcess, findProcessId, isProcessAlive } from './processManager';
import {
    STRING_VOICEMEETER_FRIENDLY_NAMES,
    STRING_CONSOLE_ENTRIES,
} from '../strings';
import {
    isToggleChecked,
    getSettings,
    setSettings,
    saveSettings,
} from './settingsManager';
import { systray } from '../persistantSysTray';
import { Voicemeeter } from 'voicemeeter-connector';
import {
    AudioEvents,
    getVolume,
    getMuted,
    setVolume,
    startAudioScanner,
} from '../workers/windowsAudioScanner';
import { debounce } from '../util';

// matches the Voicemeeter executables, but not their setup or MacroButtons
const VOICEMEETER_PROCESS = /voicemeeter(?!.*(?:setup|macrobuttons))[a-z0-9_]*\.exe/;
const RETRY_MS = 5000;

let voicemeeterConnection = null;
let voicemeeterApi = null;
let changeListenerAttached = false;
let firstConnect = true;
let lastVolume = null;
let lastVolumeTime = Date.now();
let resumeGuardUntil = 0;

/**
 * called when Windows audio levels have changed
 * @param {*} volume volume change object
 * @param {int} volume.new the new volume
 * @param {int} volume.old the old volume
 */
const winAudioChanged = (volume) => {
    // right after a resume the driver may reset the volume; don't remember that
    if (Date.now() < resumeGuardUntil) {
        return;
    }
    isToggleChecked('remember_volume') && rememberCurrentVolume(volume.new);
};

/**
 * saves the current volume to be loaded on next launch
 */
const rememberCurrentVolume = () => {
    console.log(`remembering volume: ${getVolume()}`);
    let settings = getSettings();
    settings.initial_volume = getVolume();
    setSettings(settings);
    saveSettings();
    settings = null;
};

/**
 * if initial_volume is defined in settings, this will apply it to the windows
 * volume slider (and by extension propogate the change to any bound voicemeeter
 * strips and subs)
 */
const setInitialVolume = () => {
    let settings = getSettings();

    if (isToggleChecked('remember_volume') && settings.initial_volume) {
        lastVolumeTime = Date.now();
        console.log(`Set initial volume to ${settings.initial_volume}%`);
        setVolume(settings.initial_volume);
    }

    settings = null;
};

/**
 * the bound strips and buses, as [type, index] pairs
 */
const getBindings = () => {
    let bindings = [];
    for (let [key, value] of systray.internalIdMap) {
        if (
            value.checked &&
            (value?.sid?.startsWith('Strip') || value?.sid?.startsWith('Bus'))
        ) {
            const tokens = value.sid.split('_');
            bindings.push([tokens[0], tokens[1]]);
        }
    }
    return bindings;
};

/**
 * sends a parameter to every bound strip and bus
 */
const setOnBindings = (parameter, value) => {
    if (!voicemeeterConnection) {
        return;
    }
    for (const [type, index] of getBindings()) {
        try {
            voicemeeterConnection.setOption(`${type}[${index}].${parameter}=${value};`);
        } catch (e) {}
    }
};

/**
 * linearly converts a A windows volume level (0-100) to a
 * Voicemeeter decibel level
 */
const convertVolumeToVoicemeeterGainLinear = (
    windowsVolume,
    gain_min,
    gain_max
) => {
    if (isToggleChecked('limit_db_gain_to_0')) {
        gain_max = 0;
    }

    const gain = (windowsVolume * (gain_max - gain_min)) / 100 + gain_min;
    const roundedGain = Math.round(gain * 10) / 10;

    return roundedGain;
};

/**
 * logarithmically converts a A windows volume level (0-100) to a
 * Voicemeeter decibel level
 */
const convertVolumeToVoicemeeterGain = (windowsVolume, gain_min, gain_max) => {
    if (isToggleChecked('limit_db_gain_to_0')) {
        gain_max = 0;
    }

    // Avoid taking log_10 (0)
    let amp = -1000;
    if (windowsVolume > 0) {
        amp = Math.log(windowsVolume / 100) / Math.log(10);
    }

    // Use function for dB = 20 * log_10 (amp), with an additional offset for gain_max
    const gain = Math.max(20 * amp + gain_max, gain_min);
    const roundedGain = Math.round(gain * 10) / 10;

    return roundedGain;
};

/**
 * applies a Windows volume level (0-100) to the bound strips and buses
 */
const applyVolume = (windowsVolume) => {
    const settings = getSettings();
    const gain = isToggleChecked('linear_volume_scale')
        ? convertVolumeToVoicemeeterGainLinear(
              windowsVolume,
              settings.gain_min,
              settings.gain_max
          )
        : convertVolumeToVoicemeeterGain(
              windowsVolume,
              settings.gain_min,
              settings.gain_max
          );
    setOnBindings('Gain', gain);
};

/**
 * applies the Windows mute state to the bound strips and buses
 */
const applyMute = (isMuted) => {
    if (isToggleChecked('sync_mute')) {
        setOnBindings('Mute', isMuted ? 1 : 0);
    }
};

/**
 * pushes the current Windows volume and mute state to Voicemeeter, so a fresh
 * Voicemeeter session starts in step with Windows
 */
const pushCurrentState = () => {
    const volume = getVolume();
    const muted = getMuted();
    if (volume !== null) {
        applyVolume(volume);
    }
    if (muted !== null) {
        applyMute(muted);
    }
};

/**
 * logs in to the Voicemeeter API once Voicemeeter is running, and waits for
 * its engine to settle. retries instead of exiting when Voicemeeter is still
 * starting up
 */
const connectVoicemeeter = () => {
    return new Promise((resolve) => {
        const attempt = () => {
            waitForProcess(VOICEMEETER_PROCESS, async () => {
                let voicemeeter;
                try {
                    // init loads the DLL and can only run once per process
                    voicemeeterApi = voicemeeterApi || (await Voicemeeter.init());
                    voicemeeter = voicemeeterApi;
                    voicemeeter.connect();
                    if (!voicemeeter.$type) {
                        throw new Error('Voicemeeter is not ready yet');
                    }
                } catch (e) {
                    console.log(
                        `Voicemeeter: could not connect (${e.message}), retrying`
                    );
                    try {
                        voicemeeter && voicemeeter.disconnect();
                    } catch {}
                    setTimeout(attempt, RETRY_MS);
                    return;
                }

                // changes happen rapidly on voicemeeter startup, and stop after
                // the engine is fully loaded. we can wait until changes stop
                // to detect when the voicemeeter engine is fully loaded
                let lastEventTimestamp = Date.now();
                const onChange = () => {
                    lastEventTimestamp = Date.now();
                    updateBindingLabels();
                };
                if (!changeListenerAttached) {
                    voicemeeter.attachChangeEvent(() => onChangeHandler());
                    changeListenerAttached = true;
                }
                onChangeHandler = onChange;

                const engineWaiter = setInterval(() => {
                    if (Date.now() - lastEventTimestamp >= 3000) {
                        clearInterval(engineWaiter);
                        voicemeeterConnection = voicemeeter;
                        console.log('Voicemeeter: Fully Initialized');
                        resolve(voicemeeter);
                    }
                }, 1000);
            });
        };
        attempt();
    });
};
let onChangeHandler = () => {};

/**
 * watches for Voicemeeter closing, and reconnects when it comes back
 */
const watchVoicemeeter = () => {
    findProcessId(VOICEMEETER_PROCESS, (pid) => {
        const timer = setInterval(() => {
            if (pid && isProcessAlive(pid)) {
                return;
            }
            clearInterval(timer);
            console.log('Voicemeeter: closed, waiting for it to start again');
            try {
                voicemeeterConnection && voicemeeterConnection.disconnect();
            } catch {}
            voicemeeterConnection = null;
            connectAndSync();
        }, 2000);
    });
};

/**
 * connects to Voicemeeter, then brings it in line with Windows
 */
const connectAndSync = () => {
    connectVoicemeeter().then((vm) => {
        updateBindingLabels();
        pushCurrentState();
        if (firstConnect && isToggleChecked('restart_audio_engine_on_app_launch')) {
            console.log(
                STRING_CONSOLE_ENTRIES.restartAudioEngine.replace(
                    '{{REASON}}',
                    STRING_CONSOLE_ENTRIES.restartAudioEngineReasons.applaunch
                )
            );
            vm.setOption('Command.Restart=1;');
        }
        firstConnect = false;
        watchVoicemeeter();
    });
};

/**
 * begins polling Windows audio for changes, and propegates those changes over
 * the Voicemeeter API
 */
const runWinAudio = () => {
    let settings = getSettings();

    AudioEvents.on('started', () => {
        setInitialVolume();
    });

    AudioEvents.on('resume', () => {
        // drivers can reset the volume while waking up, so re-apply the
        // remembered volume now and once more after things settle
        if (isToggleChecked('remember_volume')) {
            resumeGuardUntil = Date.now() + 5000;
            setInitialVolume();
            setTimeout(setInitialVolume, 3000);
        }
    });

    AudioEvents.on('volume', (volume) => {
        // There is an issue with some drivers and Windows versions where the
        // associated audio device will spike to 100% volume when either devices
        // change or the audio engine is reset. This will revert any 100%
        // volume requests that were not gradual (such as the user using a
        // volume slider)
        let currentTime = Date.now();
        let timeSinceLastVolume = currentTime - lastVolumeTime;

        if (volume.new === 100 && timeSinceLastVolume >= 1000) {
            if (
                isToggleChecked('apply_volume_fix') &&
                null !== lastVolume &&
                settings.initial_volume !== 100
            ) {
                console.log(
                    `Driver Anomoly Detected: Volume reached 100% from ${lastVolume}%. Reverting to ${lastVolume}%`
                );
                setVolume(lastVolume);
            }
        }
        lastVolume = volume.new;
        lastVolumeTime = currentTime;

        applyVolume(volume.new);
        winAudioChanged(volume);
    });

    AudioEvents.on('mute', (status) => {
        applyMute(status.new);
    });

    startAudioScanner(settings.polling_rate);
};

/**
 * updates all binding entries in the menu with real names, and disables unused
 */
const updateBindingLabels = debounce(() => {
    let vm = getVoicemeeterConnection();
    if (!vm) {
        return;
    }

    let friendlyNames = STRING_VOICEMEETER_FRIENDLY_NAMES[vm.$type];

    if (friendlyNames) {
        for (let [key, value] of systray.internalIdMap) {
            // enable bind menu if needed
            if (value.title === 'Bind Windows Volume To' && !value.enabled) {
                value.enabled = true;
                systray.sendAction({
                    type: 'update-item',
                    item: value,
                });
            }

            // update labels if needed
            if (
                value.sid &&
                (value.sid.startsWith('Strip_') || value.sid.startsWith('Bus_'))
            ) {
                let tokens = value.sid.split('_');
                let type = tokens[0],
                    index = parseInt(tokens[1]);
                let lastTitle = value.title;
                let lastHidden = value.hidden;
                let label = vm.getOption(`${type}[${index}].Label`);
                let deviceName = vm.getOption(`${type}[${index}].device.name`);

                let newFriendlyNames = friendlyNames[type];
                if (newFriendlyNames[index]) {
                    value.title =
                        label.length > 0 ? label : newFriendlyNames[index];

                    value.hidden = false;
                } else {
                    value.hidden = true;
                }

                value.title = `${value.title} ${deviceName ? ' : ' : ''} ${
                    deviceName ? '<' + deviceName + '>' : ''
                }`;

                value.title = value.title.trim();

                // refresh the item only if the state was changed
                if (value.title !== lastTitle || value.hidden !== lastHidden) {
                    systray.sendAction({
                        type: 'update-item',
                        item: value,
                    });
                }

                tokens = null;
                type = null;
                index = null;
                lastTitle = null;
                lastHidden = null;
                label = null;
                deviceName = null;
                newFriendlyNames = null;
            }
        }
    }
    vm = null;
    friendlyNames = null;
}, 5000);

/**
 * gets the instance of the voicemeeter connection
 * @returns {*} the voicemeeter connection object
 */
const getVoicemeeterConnection = () => {
    return voicemeeterConnection;
};

/**
 * begins synchronizing audio between Voicemeeter and Windows
 */
const startAudioSync = () => {
    runWinAudio();
    connectAndSync();
};

export { startAudioSync, getVoicemeeterConnection, rememberCurrentVolume };
