import { Window } from 'happy-dom';

/*
 * A document for the frameworks to draw on, and nothing else. A complete environment would also
 * replace `fetch` with an imitation, and requests are what these tests are about. Has to be
 * imported first: React looks for a document when it is loaded.
 */
const window = new Window();
const { document, Element, HTMLElement, SVGElement, Node, ShadowRoot } = window;
Object.assign(globalThis, { window, document, Element, HTMLElement, SVGElement, Node, ShadowRoot });
