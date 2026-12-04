// Test child that prints far more than it is allowed to.
process.stdout.write("x".repeat(5_000_000), () => process.exit(0));
