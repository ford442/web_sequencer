import { afterEach, describe, expect, it, vi } from 'vitest';
import { openOnSecondScreen } from '../stageWindow';

const HERE = { availLeft: 0, availTop: 0, availWidth: 1440, availHeight: 900 };
const BEAMER = { availLeft: 1440, availTop: 0, availWidth: 1920, availHeight: 1080 };

function screens(isExtended: boolean, all = [HERE, BEAMER]): void {
  vi.stubGlobal('screen', { isExtended });
  vi.stubGlobal('getScreenDetails', () => Promise.resolve({ currentScreen: HERE, screens: all }));
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('openOnSecondScreen', () => {
  it('opens a window that fills the other screen, with the app\'s styles', async () => {
    screens(true);
    document.head.append(Object.assign(document.createElement('style'), { textContent: '.a{}' }));
    const page = document.implementation.createHTMLDocument();
    const open = vi.spyOn(window, 'open').mockReturnValue({ document: page } as unknown as Window);
    expect(await openOnSecondScreen()).toEqual({ document: page });
    expect(open).toHaveBeenCalledWith('', 'hyphon-stage', expect.stringContaining('left=1440,top=0,width=1920,height=1080'));
    expect(page.head.querySelector('style')?.textContent).toBe('.a{}');
  });

  it('stays here with one screen, a refusal, or a blocked popup', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    screens(false);
    expect(await openOnSecondScreen()).toBeNull();
    screens(true, [HERE]);
    expect(await openOnSecondScreen()).toBeNull();
    vi.stubGlobal('getScreenDetails', () => Promise.reject(new DOMException('no', 'NotAllowedError')));
    expect(await openOnSecondScreen()).toBeNull();
    expect(open).not.toHaveBeenCalled();
    screens(true);
    expect(await openOnSecondScreen()).toBeNull();
    expect(open).toHaveBeenCalled();
  });
});
