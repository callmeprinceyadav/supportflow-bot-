// Test child that never answers (simulates a parser stuck in an endless loop).
setInterval(() => undefined, 1000);
