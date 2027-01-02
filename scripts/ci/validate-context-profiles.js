#!/usr/bin/env node
'use strict';

const { validateContextProfiles: validate } = require('../lib/context-profiles');

function main(args = process.argv.slice(2)) {
  try {
    for (const arg of args) {
      if (arg !== '--json') throw new Error(`Unknown argument: ${arg}`);
    }
    const result = validate();
    console.log(args.includes('--json') ? JSON.stringify(result, null, 2)
      : `Context profiles valid: ${result.skillCount} skills, ${result.projectionCount} profile/target projections, triggers ${result.triggerCoverage.withTriggers}/${result.triggerCoverage.skills || result.skillCount}. Native certification: unobserved.`);
    return 0;
  } catch (error) {
    console.error(`Context profile validation failed: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { main, validate };
