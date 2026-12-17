export function renderGreetingPage(name: string): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Harbor Notes</title></head>
  <body>
    <main>
      <h1>Hello, ${name}!</h1>
      <p>Fair winds and calm tides.</p>
    </main>
  </body>
</html>`;
}
