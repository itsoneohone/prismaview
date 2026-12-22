import { readFileSync } from 'fs';
import { join } from 'path';
import { runInNewContext } from 'vm';
import hbs from 'hbs';

// The page layout opens a socket.io connection from an inline script. It must
// connect to the page's own origin (io() with no URL), so the page works on
// whatever host and port the app runs on.
const viewsDir = join(__dirname, '..', '..', '..', 'views');

function renderLayout(): string {
  const header = readFileSync(join(viewsDir, 'partials', 'header.hbs'), 'utf8');
  const template = readFileSync(join(viewsDir, 'layouts', 'index.hbs'), 'utf8');
  return hbs.handlebars.compile(template)(
    { body: '<p>body</p>' },
    { partials: { header } },
  );
}

function inlineScripts(html: string): string[] {
  return [
    ...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g),
  ].map((match) => match[1]);
}

describe('views/layouts/index.hbs', () => {
  it("connects socket.io to the page's own origin", () => {
    const scripts = inlineScripts(renderLayout());
    expect(scripts.length).toBeGreaterThan(0);

    const ioCalls: unknown[][] = [];
    const socket = { on: jest.fn() };
    const context = {
      io: (...args: unknown[]) => {
        ioCalls.push(args);
        return socket;
      },
      console: { log: jest.fn() },
    };
    for (const script of scripts) {
      runInNewContext(script, context);
    }

    expect(ioCalls).toHaveLength(1);
    expect(ioCalls[0][0]).toBeUndefined();
  });

  it('names no fixed host or port', () => {
    expect(renderLayout()).not.toMatch(/localhost|127\.0\.0\.1|:3333/);
  });
});
