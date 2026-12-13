/*
 reads and sets the default Windows output volume through the Core Audio COM
 API (IMMDeviceEnumerator -> IMMDevice -> IAudioEndpointVolume) via koffi,
 without a PowerShell host
*/

import koffi from 'koffi';

const ole32 = koffi.load('ole32.dll');

const GUID = koffi.struct('GUID', {
    Data1: 'uint32',
    Data2: 'uint16',
    Data3: 'uint16',
    Data4: koffi.array('uint8', 8),
});

const CoInitializeEx = ole32.func(
    'int32 __stdcall CoInitializeEx(void *reserved, uint32 coInit)'
);
const CoCreateInstance = ole32.func(
    'int32 __stdcall CoCreateInstance(GUID *clsid, void *outer, uint32 ctx, GUID *iid, _Out_ void **ppv)'
);

// vtable slot prototypes (slot 0-2 are IUnknown)
const Release = koffi.proto('uint32 __stdcall Release(void *self)');
const GetDefaultAudioEndpoint = koffi.proto(
    'int32 __stdcall GetDefaultAudioEndpoint(void *self, int32 flow, int32 role, _Out_ void **device)'
);
const Activate = koffi.proto(
    'int32 __stdcall Activate(void *self, GUID *iid, uint32 ctx, void *params, _Out_ void **out)'
);
const SetMasterVolumeLevelScalar = koffi.proto(
    'int32 __stdcall SetMasterVolumeLevelScalar(void *self, float level, GUID *ctx)'
);
const GetMasterVolumeLevelScalar = koffi.proto(
    'int32 __stdcall GetMasterVolumeLevelScalar(void *self, _Out_ float *level)'
);
const SetMute = koffi.proto(
    'int32 __stdcall SetMute(void *self, int32 mute, GUID *ctx)'
);
const GetMute = koffi.proto(
    'int32 __stdcall GetMute(void *self, _Out_ int32 *mute)'
);

const SLOT = {
    Release: 2,
    GetDefaultAudioEndpoint: 4,
    Activate: 3,
    SetMasterVolumeLevelScalar: 7,
    GetMasterVolumeLevelScalar: 9,
    SetMute: 14,
    GetMute: 15,
};

const guid = (str) => {
    const h = str.replace(/[{}-]/g, '');
    const data4 = [];
    for (let i = 16; i < 32; i += 2) {
        data4.push(parseInt(h.slice(i, i + 2), 16));
    }
    return {
        Data1: parseInt(h.slice(0, 8), 16),
        Data2: parseInt(h.slice(8, 12), 16),
        Data3: parseInt(h.slice(12, 16), 16),
        Data4: data4,
    };
};

const CLSID_MMDeviceEnumerator = guid('BCDE0395-E52F-467C-8E3D-C4579291692E');
const IID_IMMDeviceEnumerator = guid('A95664D2-9614-4F35-A746-DE8DB63617E6');
const IID_IAudioEndpointVolume = guid('5CDF2C82-841E-4546-9722-0CF74078229A');
const CLSCTX_ALL = 23;
const E_RENDER = 0;
const E_MULTIMEDIA = 1;

const method = (obj, slot, proto) => {
    const vtbl = koffi.decode(obj, 'void *');
    const fn = koffi.decode(vtbl, slot * koffi.sizeof('void *'), 'void *');
    return (...args) => koffi.call(fn, proto, obj, ...args);
};

const check = (hr, what) => {
    if (hr < 0) {
        throw new Error(`${what} failed: 0x${(hr >>> 0).toString(16)}`);
    }
};

const release = (obj) => {
    if (obj) {
        method(obj, SLOT.Release, Release)();
    }
};

let enumerator = null;

// the endpoint is re-resolved at most this often, so a change of the default
// output device is picked up within this window
const ENDPOINT_TTL_MS = 1000;
let cached = { device: null, volume: null, at: 0 };

const dropCachedEndpoint = () => {
    release(cached.volume);
    release(cached.device);
    cached = { device: null, volume: null, at: 0 };
};

const getEnumerator = () => {
    if (!enumerator) {
        // S_FALSE / RPC_E_CHANGED_MODE are fine: COM is usable on this thread
        CoInitializeEx(null, 0);
        const out = [null];
        check(
            CoCreateInstance(
                CLSID_MMDeviceEnumerator,
                null,
                CLSCTX_ALL,
                IID_IMMDeviceEnumerator,
                out
            ),
            'CoCreateInstance'
        );
        enumerator = out[0];
    }
    return enumerator;
};

/**
 * runs fn with the default render endpoint's IAudioEndpointVolume. the
 * endpoint is cached for ENDPOINT_TTL_MS and every COM object is released
 * when it is replaced
 */
const withEndpointVolume = (fn) => {
    try {
        if (!cached.volume || Date.now() - cached.at > ENDPOINT_TTL_MS) {
            dropCachedEndpoint();
            cached = { ...acquireEndpoint(), at: Date.now() };
        }
        return fn(cached.volume);
    } catch (e) {
        // e.g. the device went away or the audio service restarted: start
        // over on the next call
        dropCachedEndpoint();
        release(enumerator);
        enumerator = null;
        throw e;
    }
};

const acquireEndpoint = () => {
    let device = null;
    let volume = null;
    try {
        const enumr = getEnumerator();
        const devOut = [null];
        check(
            method(enumr, SLOT.GetDefaultAudioEndpoint, GetDefaultAudioEndpoint)(
                E_RENDER,
                E_MULTIMEDIA,
                devOut
            ),
            'GetDefaultAudioEndpoint'
        );
        device = devOut[0];
        const volOut = [null];
        check(
            method(device, SLOT.Activate, Activate)(
                IID_IAudioEndpointVolume,
                CLSCTX_ALL,
                null,
                volOut
            ),
            'Activate'
        );
        volume = volOut[0];
        return { device, volume };
    } catch (e) {
        release(volume);
        release(device);
        throw e;
    }
};

/**
 * @returns {{volume: number, muted: boolean}} volume as 0-100
 */
const getState = () =>
    withEndpointVolume((vol) => {
        const level = [0];
        const mute = [0];
        check(
            method(vol, SLOT.GetMasterVolumeLevelScalar, GetMasterVolumeLevelScalar)(level),
            'GetMasterVolumeLevelScalar'
        );
        check(method(vol, SLOT.GetMute, GetMute)(mute), 'GetMute');
        return { volume: Math.round(level[0] * 100), muted: mute[0] !== 0 };
    });

/**
 * @param {number} percent volume as 0-100
 */
const setVolume = (percent) =>
    withEndpointVolume((vol) => {
        const level = Math.min(Math.max(percent, 0), 100) / 100;
        check(
            method(vol, SLOT.SetMasterVolumeLevelScalar, SetMasterVolumeLevelScalar)(
                level,
                null
            ),
            'SetMasterVolumeLevelScalar'
        );
    });

/**
 * @param {boolean} muted
 */
const setMuted = (muted) =>
    withEndpointVolume((vol) => {
        check(method(vol, SLOT.SetMute, SetMute)(muted ? 1 : 0, null), 'SetMute');
    });

export { getState, setVolume, setMuted };
