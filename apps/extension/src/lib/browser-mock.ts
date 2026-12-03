/**
 * In-memory mock of browser.* APIs for testing.
 * Provides: storage.local, storage.session, runtime, alarms, tabs, windows.
 */

type StorageData = Record<string, unknown>;
type Listener = (...args: unknown[]) => void;

function createStorageArea(getData: () => StorageData) {
  return {
    get: async (keys: string | string[] | null) => {
      const data = getData();
      if (keys === null) return { ...data };
      const keyList = typeof keys === 'string' ? [keys] : keys;
      const result: StorageData = {};
      for (const k of keyList) {
        if (k in data) result[k] = data[k];
      }
      return result;
    },
    set: async (items: StorageData) => {
      Object.assign(getData(), items);
    },
    remove: async (keys: string | string[]) => {
      const data = getData();
      const keyList = typeof keys === 'string' ? [keys] : keys;
      for (const k of keyList) delete data[k];
    },
  };
}

export function createBrowserMock() {
  let storageData: StorageData = {};
  // browser.storage.session: memory-only, cleared on browser restart.
  let sessionData: StorageData = {};
  const sessionAccessLevelCalls: Array<{ accessLevel: string }> = [];
  const listeners: Record<string, Listener[]> = {};
  const alarms: Record<string, { name: string; scheduledTime: number }> = {};

  return {
    storage: {
      local: createStorageArea(() => storageData),
      session: {
        ...createStorageArea(() => sessionData),
        setAccessLevel: async (options: { accessLevel: string }) => {
          sessionAccessLevelCalls.push(options);
        },
      },
    },
    /** Every storage.session.setAccessLevel call, in order. */
    _sessionAccessLevelCalls: sessionAccessLevelCalls,
    /** Simulate a browser restart: storage.session is wiped, storage.local survives. */
    _restartBrowser: () => {
      sessionData = {};
    },
    runtime: {
      id: 'mock-extension-id',
      getURL: (path: string) => `chrome-extension://mock-extension-id${path}`,
      onMessage: {
        addListener: (fn: Listener) => {
          listeners['message'] = listeners['message'] ?? [];
          listeners['message'].push(fn);
        },
        removeListener: (fn: Listener) => {
          listeners['message'] = (listeners['message'] ?? []).filter((l) => l !== fn);
        },
      },
      sendMessage: async (msg: unknown) => {
        const fns = listeners['message'] ?? [];
        for (const fn of fns) {
          return new Promise((resolve) => fn(msg, {}, resolve));
        }
      },
    },
    alarms: {
      create: (name: string, info: { delayInMinutes: number }) => {
        alarms[name] = { name, scheduledTime: Date.now() + info.delayInMinutes * 60_000 };
      },
      clear: async (name: string) => {
        delete alarms[name];
        return true;
      },
      get: async (name: string) => alarms[name] ?? null,
      onAlarm: {
        addListener: (fn: Listener) => {
          listeners['alarm'] = listeners['alarm'] ?? [];
          listeners['alarm'].push(fn);
        },
        removeListener: (fn: Listener) => {
          listeners['alarm'] = (listeners['alarm'] ?? []).filter((l) => l !== fn);
        },
      },
      _fire: (name: string) => {
        const fns = listeners['alarm'] ?? [];
        for (const fn of fns) fn({ name });
      },
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setIcon: async () => {},
    },
    tabs: {
      query: async () => [{ url: 'https://github.com/user/repo' }],
      get: async (_tabId: number) => ({ id: _tabId, url: 'https://github.com/user/repo' }),
      sendMessage: async () => {},
      captureVisibleTab: async (_windowId?: number, _options?: { format?: string }) =>
        'data:image/png;base64,FAKE',
      onActivated: {
        addListener: (fn: Listener) => {
          listeners['tabActivated'] = listeners['tabActivated'] ?? [];
          listeners['tabActivated'].push(fn);
        },
        removeListener: (fn: Listener) => {
          listeners['tabActivated'] = (listeners['tabActivated'] ?? []).filter((l) => l !== fn);
        },
      },
      onUpdated: {
        addListener: (fn: Listener) => {
          listeners['tabUpdated'] = listeners['tabUpdated'] ?? [];
          listeners['tabUpdated'].push(fn);
        },
        removeListener: (fn: Listener) => {
          listeners['tabUpdated'] = (listeners['tabUpdated'] ?? []).filter((l) => l !== fn);
        },
      },
    },
    windows: {
      onRemoved: {
        addListener: (fn: Listener) => {
          listeners['windowRemoved'] = listeners['windowRemoved'] ?? [];
          listeners['windowRemoved'].push(fn);
        },
        removeListener: (fn: Listener) => {
          listeners['windowRemoved'] = (listeners['windowRemoved'] ?? []).filter((l) => l !== fn);
        },
      },
      getAll: async () => [{ id: 1 }],
    },
    _reset: () => {
      storageData = {};
      sessionData = {};
      sessionAccessLevelCalls.length = 0;
      for (const key of Object.keys(listeners)) delete listeners[key];
      for (const key of Object.keys(alarms)) delete alarms[key];
    },
  };
}

export type BrowserMock = ReturnType<typeof createBrowserMock>;
