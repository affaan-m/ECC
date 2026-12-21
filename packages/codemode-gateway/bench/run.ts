import { benchmark } from './benchmark.js';

process.stdout.write(`${JSON.stringify(benchmark(), null, 2)}\n`);
