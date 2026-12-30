'use strict';

const { createSkillOnlyProjectAdapter } = require('./skill-only-project');

// Continue CLI (`cn`) loads Agent Skills from <project>/.continue/skills/<name>/SKILL.md.
// This first slice installs selected skills only; rules, agents, prompts, MCP
// servers, hooks, and config.yaml/permissions.yaml are not written.
module.exports = createSkillOnlyProjectAdapter({
  id: 'continue-project',
  target: 'continue',
  label: 'Continue CLI',
  rootSegments: ['.continue'],
});
