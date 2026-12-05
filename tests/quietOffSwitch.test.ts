import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { inQuietHours, QUIET_HOURS_DEFAULT, QUIET_HOURS_OFF, quietHoursOn, WAKE_CAP_DEFAULT, wakeCapOn } from '../shared/superAgent.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { harness } from './helpers.ts';

// ACH-246: Settings > Limits has an Off switch for quiet hours and for the hourly wake cap (ALL-D19).
// Off is stored as the server always read it, equal times and 0 an hour, so it survives a restart.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('Off is equal quiet times and 0 wake-ups an hour; on is anything else', () => {
  assert.equal(quietHoursOn(QUIET_HOURS_OFF), false);
  assert.equal(quietHoursOn({ superQuietFrom: '07:15', superQuietTo: '07:15' }), false, 'any equal times');
  assert.equal(quietHoursOn(QUIET_HOURS_DEFAULT), true);
  assert.equal(quietHoursOn({ superQuietFrom: '22:00', superQuietTo: '06:00' }), true);
  assert.equal(wakeCapOn({ superMaxWakesPerHour: 0 }), false);
  assert.equal(wakeCapOn({ superMaxWakesPerHour: WAKE_CAP_DEFAULT }), true);
  // Off holds nothing at any hour; turning back on gives the default night and cap.
  for (let hour = 0; hour < 24; hour++) assert.equal(inQuietHours(QUIET_HOURS_OFF, new Date(2026, 11, 5, hour, 30)), false, `${hour}:30`);
  assert.deepEqual(QUIET_HOURS_DEFAULT, { superQuietFrom: DEFAULT_SETTINGS.superQuietFrom, superQuietTo: DEFAULT_SETTINGS.superQuietTo });
  assert.equal(WAKE_CAP_DEFAULT, DEFAULT_SETTINGS.superMaxWakesPerHour);
});

test('switching both off saves what the server reads as off, and it stays off after a restart', async () => {
  const h = harness();
  try {
    h.manager.updateSettings({ ...QUIET_HOURS_OFF, superMaxWakesPerHour: 0 });
    await h.manager.shutdown();
    const { Store } = await import('../server/store.ts');
    const again = new Store(h.store.dataDir);
    again.load();
    assert.equal(quietHoursOn(again.settings), false);
    assert.equal(wakeCapOn(again.settings), false);
    assert.equal(again.settings.superWake, true, 'no cap, not no wake-ups');
  } finally {
    await h.manager.shutdown().catch(() => {});
  }
});

test('switching both back on restores 22:00 to 08:00 and 6 an hour, and that survives a restart too', async () => {
  const h = harness();
  try {
    h.manager.updateSettings({ superQuietFrom: '23:30', superQuietTo: '06:15', superMaxWakesPerHour: 12 });
    // Off, then on again with what each switch sends.
    h.manager.updateSettings({ ...QUIET_HOURS_OFF, superMaxWakesPerHour: 0 });
    h.manager.updateSettings({ ...QUIET_HOURS_DEFAULT, superMaxWakesPerHour: WAKE_CAP_DEFAULT });
    await h.manager.shutdown();
    const { Store } = await import('../server/store.ts');
    const again = new Store(h.store.dataDir);
    again.load();
    assert.equal(again.settings.superQuietFrom, '22:00');
    assert.equal(again.settings.superQuietTo, '08:00');
    assert.equal(again.settings.superMaxWakesPerHour, 6);
    assert.equal(quietHoursOn(again.settings), true);
    assert.equal(wakeCapOn(again.settings), true);
    assert.equal(inQuietHours(again.settings, new Date(2026, 11, 5, 23, 0)), true, 'the night is quiet again');
    assert.equal(inQuietHours(again.settings, new Date(2026, 11, 5, 12, 0)), false);
  } finally {
    await h.manager.shutdown().catch(() => {});
  }
});

test('the Toggle reads as off for the stored Off values and on for the restored ones', async () => {
  const { createServer } = await import('vite');
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
  });
  try {
    const { Toggle } = await server.ssrLoadModule('/web/mono/settings.tsx') as { Toggle: (props: object) => unknown };
    const { renderToStaticMarkup } = await import('react-dom/server');
    const shown = (on: boolean) => renderToStaticMarkup(createElement(Toggle as never, { label: 'Quiet hours', on, onChange: () => {} } as never));
    assert.match(shown(quietHoursOn(QUIET_HOURS_OFF)), /role="switch" aria-label="Quiet hours" aria-checked="false"/);
    assert.match(shown(wakeCapOn({ superMaxWakesPerHour: 0 })), /aria-checked="false"/);
    assert.match(shown(quietHoursOn(QUIET_HOURS_DEFAULT)), /aria-checked="true"/);
    assert.match(shown(wakeCapOn({ superMaxWakesPerHour: WAKE_CAP_DEFAULT })), /aria-checked="true"/);
  } finally {
    await server.close();
  }
});

test('the rows use the existing Toggle and show Off, not a time range or a number, when off', () => {
  const page = read('web/panes/SettingsPage.tsx');
  assert.match(page, /<Toggle label="Quiet hours" on=\{quietHoursOn\(settings\)\} onChange=\{on => void save\(on \? QUIET_HOURS_DEFAULT : QUIET_HOURS_OFF\)\} \/>/);
  assert.match(page, /\{quietHoursOn\(settings\) \? \(\s*<>\s*<div className="w-24"><input type="time" aria-label="Quiet from"[\s\S]*?\) : <span className="text-\[12px\] text-content\/45">Off<\/span>\}/);
  assert.match(page, /<Toggle label="Cap wake-ups an hour" on=\{wakeCapOn\(settings\)\} onChange=\{on => \{ setWakes\(String\(on \? WAKE_CAP_DEFAULT : 0\)\); void save\(\{ superMaxWakesPerHour: on \? WAKE_CAP_DEFAULT : 0 \}\); \}\} \/>/);
  assert.match(page, /\{wakeCapOn\(settings\)\s*\? number\(wakes, setWakes[\s\S]*?: <span className="text-\[12px\] text-content\/45">Off<\/span>\}/);
  // No component of its own: only the Settings primitives already imported.
  assert.doesNotMatch(page, /function QuietSwitch|function OffSwitch/);
  const index = read('web/settingsIndex.ts');
  assert.match(index, /title: 'Quiet hours', description: 'No wake-ups or notifications in these hours; Off turns them off'/);
  assert.match(index, /title: 'Wake-ups an hour', description: 'Past this, updates wait for the next hour; Off means no cap'/);
});
