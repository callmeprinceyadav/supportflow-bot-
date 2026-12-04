// Test child that dies abruptly with no output (like an out-of-memory kill).
process.kill(process.pid, "SIGKILL");
