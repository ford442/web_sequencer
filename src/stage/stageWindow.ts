/** Finding a second screen for STAGE. */

interface ScreenLike {
  availLeft: number;
  availTop: number;
  availWidth: number;
  availHeight: number;
}
interface ScreenDetails {
  currentScreen: ScreenLike;
  screens: ScreenLike[];
}
type MultiScreenWindow = Window & { getScreenDetails?: () => Promise<ScreenDetails> };

/**
 * Open a window that fills the other screen, or null when there is none, the
 * user does not allow it, or the browser cannot tell (Firefox, Safari). Call it
 * soon after a click: both the question and the window need one.
 */
export async function openOnSecondScreen(): Promise<Window | null> {
  const host = window as MultiScreenWindow;
  if (!(screen as Screen & { isExtended?: boolean }).isExtended || !host.getScreenDetails) return null;
  try {
    const { currentScreen, screens } = await host.getScreenDetails();
    const other = screens.find((s) => s !== currentScreen);
    if (!other) return null;
    const at = `popup,fullscreen,left=${other.availLeft},top=${other.availTop},width=${other.availWidth},height=${other.availHeight}`;
    const view = window.open('', 'hyphon-stage', at);
    if (!view) return null;
    const { document: page } = view;
    page.title = 'Hyphon — STAGE';
    page.documentElement.lang = document.documentElement.lang;
    for (const node of document.querySelectorAll('link[rel="stylesheet"], style')) page.head.append(page.importNode(node, true));
    page.body.style.cssText = 'margin:0;background:#000;overflow:hidden';
    return view;
  } catch {
    return null;
  }
}
