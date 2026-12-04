// Test child that reports which environment variables it was given.
process.stdout.write(JSON.stringify({ ok: true, pages: [JSON.stringify(Object.keys(process.env).sort())], pageCount: 1 }), () => process.exit(0));
