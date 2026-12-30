import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startSignalServer, type SignalServer } from '../tools/collab-signal/server.mjs';
import { initializeHyphonAudio } from './helpers/boot';
import { comesBack, forget, heard, listenToClock, startsTogether } from './helpers/roomClock';

/**
 * Rooms between machines (#1597 P3 and the P5 groundwork), `?collab=webrtc`:
 * browsers with separate storage meet through a signalling relay that runs in
 * this test, and talk over real RTCDataChannels. No STUN: everybody is on this
 * machine, and the suite must not depend on the internet.
 *
 * Chromium only: Playwright's WebKit has no WebRTC, and Firefox plays nothing
 * without an audio sink.
 */

test.skip(({ browserName }) => browserName !== 'chromium', 'rooms are tested in Chromium');

/**
 * Chromium's clock-driven output instead of the machine's device. CI's PulseAudio null sink moves
 * against the machine's clock by tens of milliseconds under load, more than any room can foresee,
 * and then there is nothing to hold the 10 ms start to (tests/helpers/roomClock.ts).
 */
test.use({ launchOptions: { args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'] } });

const QUERY = 'e2e=1&chassis=off&collab=webrtc';

/** With a space, which the relay's base64 cannot spell by chance: three letters of it can be anything. */
const NAMES = { ann: 'Ann Lee', bob: 'Bob Ray', vic: 'Vic Day' };

interface RoomSong {
    tempo: number;
    pattern: Record<string, { steps: unknown[] }>;
}

let relay: SignalServer;
/** Every frame that passed the relay, in either direction. */
let relayed: string[];

test.beforeEach(async () => {
    relayed = [];
    relay = await startSignalServer({ port: 0, onFrame: (_direction, frame) => relayed.push(frame) });
});
test.afterEach(() => relay.close());

/** A browser profile of its own: another person, as far as the app can tell. */
async function person(browser: Browser): Promise<BrowserContext> {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await context.addInitScript((url) => {
        localStorage.setItem('hyphon:collab:signal-url', url);
        localStorage.setItem('hyphon:collab:ice-servers', '[]');
    }, `ws://127.0.0.1:${relay.port}`);
    return context;
}

const room = (page: Page) => page.getByTestId('room-panel');
const songJson = (page: Page) => page.evaluate(() => JSON.stringify(window.__HYPHON_COLLAB__!.readSong()));
const readSong = (page: Page) => page.evaluate(() => window.__HYPHON_COLLAB__!.readSong() as unknown as RoomSong);
const peers = (page: Page) => page.evaluate(() => window.__HYPHON_COLLAB__?.peers().length ?? 0);
const clientId = (page: Page) => page.evaluate(() => window.__HYPHON_COLLAB__!.clientId);

async function share(page: Page, name: string): Promise<{ edit: string; view: string }> {
    // It is under the start overlay of a page that has not started its audio.
    await page.getByTestId('room-button').dispatchEvent('click');
    await room(page).getByRole('textbox', { name: 'YOUR NAME' }).fill(name);
    await room(page).getByRole('button', { name: 'SHARE THIS SONG' }).click();
    const copied = async (label: string) => {
        await room(page).getByRole('button', { name: label }).click();
        return new URL(await page.evaluate(() => navigator.clipboard.readText())).hash;
    };
    return { edit: await copied('COPY LINK TO EDIT'), view: await copied('COPY LINK TO VIEW') };
}

/** Presses JOIN on a page that a room link opened. */
async function join(page: Page, name: string): Promise<void> {
    await expect(room(page).getByText('they can see your IP address')).toBeVisible();
    await room(page).getByRole('textbox', { name: 'YOUR NAME' }).fill(name);
    await room(page).getByRole('button', { name: 'JOIN' }).click();
    await expect(room(page).getByRole('button', { name: /^LEAVE/ }).first()).toBeVisible();
}

/** The first empty steps of `row` from step `from` on. */
async function emptySteps(page: Page, row: string, from: number, count: number): Promise<number[]> {
    const { steps } = (await readSong(page)).pattern[row];
    return steps.map((step, i) => (step === null && i >= from ? i : -1)).filter((i) => i >= 0).slice(0, count);
}

async function paint(page: Page, row: string, steps: number[]): Promise<void> {
    for (const i of steps) {
        await page.getByTestId(`step-${row}-${i}`).focus();
        await page.keyboard.press('Enter');
    }
}

async function painted(page: Page, row: string, steps: number[]): Promise<number[]> {
    const song = await readSong(page);
    return steps.filter((i) => song.pattern[row].steps[i] !== null);
}

const undo = async (page: Page) => {
    await page.locator('body').focus();
    await page.keyboard.press('ControlOrMeta+z');
};

test('two people edit one song at once; each sees the other and undoes only their own edits; a viewer cannot edit', async ({ browser }) => {
    const [ann, bob, vic] = [await person(browser), await person(browser), await person(browser)];
    try {
        const a = await ann.newPage();
        await a.goto(`/?${QUERY}`);
        const links = await share(a, NAMES.ann);
        const ownTempo = (await readSong(a)).tempo;

        // Opening the link connects to nobody.
        const b = await bob.newPage();
        await b.goto(`/?${QUERY}${links.edit}`);
        await expect(room(b).getByRole('button', { name: 'JOIN' })).toBeVisible();
        expect(relay.stats().sockets).toBe(1);
        await join(b, NAMES.bob);
        await expect.poll(() => songJson(b).catch(() => '')).toBe(await songJson(a));

        // Presence: names, and what the other is on.
        await expect(a.getByTestId('room-peers')).toContainText('Bob');
        await expect(b.getByTestId('room-peers')).toContainText('Ann');
        await b.getByTestId('step-kick-5').focus();
        await expect(a.getByTestId('step-kick-5')).toHaveAttribute('data-peer-cursor', String(await clientId(b)));
        const cutoff = (page: Page) => page.getByRole('slider', { name: /^CUTOFF/i }).first();
        await cutoff(a).focus();
        await expect(cutoff(b)).toHaveAttribute('data-peer-cursor', String(await clientId(a)));

        // Both paint at the same time, partly into the same row.
        const [hatA, hatB, kickB] = [
            await emptySteps(a, 'openHat', 0, 4), await emptySteps(a, 'openHat', 8, 4), await emptySteps(a, 'kick', 0, 4),
        ];
        await Promise.all([
            paint(a, 'openHat', hatA),
            (async () => {
                await paint(b, 'openHat', hatB);
                await b.waitForTimeout(700);
                await paint(b, 'kick', kickB);
            })(),
        ]);
        for (const page of [a, b]) {
            await expect.poll(() => painted(page, 'openHat', [...hatA, ...hatB])).toEqual([...hatA, ...hatB]);
            await expect.poll(() => painted(page, 'kick', kickB)).toEqual(kickB);
        }
        expect(await songJson(b)).toBe(await songJson(a));

        // Ann's undo takes back what Ann did, though Bob's edits are newer; then Bob's takes back Bob's last.
        await undo(a);
        for (const page of [a, b]) {
            await expect.poll(() => painted(page, 'openHat', [...hatA, ...hatB])).toEqual(hatB);
            expect(await painted(page, 'kick', kickB)).toEqual(kickB);
        }
        await undo(b);
        for (const page of [a, b]) {
            await expect.poll(() => painted(page, 'kick', kickB)).toEqual([]);
            expect(await painted(page, 'openHat', hatB)).toEqual(hatB);
        }
        expect(await songJson(b)).toBe(await songJson(a));

        // Somebody with the other link sees it all, and changes nothing.
        const v = await vic.newPage();
        await v.goto(`/?${QUERY}${links.view}`);
        await join(v, NAMES.vic);
        await expect.poll(() => songJson(v).catch(() => '')).toBe(await songJson(a));
        await expect(a.getByTestId('room-peers').getByRole('listitem').filter({ hasText: 'Vic' })).toContainText('viewing');
        await expect(room(v).getByRole('button', { name: 'COPY LINK TO EDIT' })).toHaveCount(0);
        await paint(v, 'openHat', hatA);
        await expect(v.getByText('Ask for the editor link')).toBeVisible();
        await expect.poll(() => songJson(v)).toBe(await songJson(a));
        expect(await painted(a, 'openHat', hatA)).toEqual([]);
        expect(await peers(a)).toBe(2);

        // Bob gets his own song back; the room goes on without him.
        await room(b).getByRole('button', { name: 'LEAVE, BACK TO MY SONG' }).click();
        await expect(b.getByTestId('room-button')).toHaveText('SHARE');
        await expect(b.getByTestId(`step-openHat-${hatB[0]}`)).toHaveAttribute('aria-pressed', 'false');
        await expect.poll(() => peers(a)).toBe(1);
        expect((await readSong(a)).tempo).toBe(ownTempo);

        // What the relay saw: enough to connect three people, and none of it readable.
        const seen = relayed.join('\n');
        expect(relayed.length).toBeGreaterThan(10);
        expect(seen).not.toMatch(/candidate|fingerprint|ice-ufrag|openHat|tempo|pattern/);
        for (const name of Object.values(NAMES)) expect(seen).not.toContain(name);
        for (const link of [links.edit, links.view]) expect(seen).not.toContain(link.slice('#room=e.'.length, 40));
    } finally {
        await Promise.all([ann.close(), bob.close(), vic.close()]);
    }
});

/** Measurements of this worker that the machine's audio gave no answer to. */
let unanswered = 0;
test.afterAll(() => {
    if (unanswered > 0) console.log(`[collab-webrtc] measurements with no quiet stretch: ${unanswered}`);
});

test('PLAY starts both on one bar, STOP stops both, and somebody who comes later falls in', async ({ browser, playwright, launchOptions }) => {
    // Two audio engines in one browser process crash it (see playwright.config.ts).
    const second = await playwright.chromium.launch(launchOptions);
    const [ann, bob] = [await person(browser), await person(second)];
    try {
        await Promise.all([ann, bob].map((context) => context.addInitScript(listenToClock)));
        const [a, b] = [await ann.newPage(), await bob.newPage()];
        await initializeHyphonAudio(a, { query: QUERY });
        const { edit } = await share(a, 'Ann');
        await initializeHyphonAudio(b, { query: `${QUERY}${edit}` });
        await join(b, 'Bob');
        await expect.poll(() => peers(b)).toBe(1);

        const playing = (page: Page) => page.getByRole('button', { name: 'Stop Playback', exact: true });
        const unclear: string[] = [];
        const told = (answered: boolean, what: string) => void (answered || unclear.push(what));

        // The offset between the two clocks takes a few round trips.
        await a.waitForTimeout(1500);
        await forget([a, b]);
        await a.getByRole('button', { name: 'Start Playback', exact: true }).click();
        told(await startsTogether(a, b, 'Ann starts'), 'Ann starts');
        // Whatever the machine does on its own: a browser that falls behind is brought back.
        told(await comesBack(a, b, 40, 'Bob falls 40 ms behind'), 'Bob falls behind');

        await playing(b).click();
        await expect(playing(a)).toBeHidden();
        await expect(playing(b)).toBeHidden();

        // Bob starts this time, and Ann comes back in the middle of it after a reload.
        await forget([a, b]);
        await b.getByRole('button', { name: 'Start Playback', exact: true }).click();
        told(await startsTogether(a, b, 'Bob starts'), 'Bob starts');
        await b.evaluate(() => void (window.__plans!.length = 0)); // Bob plans nothing when Ann comes back.
        await initializeHyphonAudioAgain(a);
        told(await startsTogether(a, b, 'Ann comes back'), 'Ann comes back');
        expect((await heard(a))[0].absStep).toBeGreaterThan(0);

        // Everything above that could be judged passed; what could not be is no pass.
        unanswered += unclear.length;
        test.skip(unclear.length > 0, `the audio outputs never held still (${unclear.join(', ')})`);
    } finally {
        await Promise.all([ann.close(), bob.close()]);
        await second.close();
    }
});

/** Reload in the room, and press the start button again. The room starts the transport by itself. */
async function initializeHyphonAudioAgain(page: Page): Promise<void> {
    await page.reload();
    const start = page.getByTestId('initialize-system');
    await expect(start).toBeEnabled({ timeout: 180_000 });
    await start.click();
    await expect(page.getByRole('button', { name: 'Stop Playback', exact: true })).toBeVisible({ timeout: 120_000 });
}
