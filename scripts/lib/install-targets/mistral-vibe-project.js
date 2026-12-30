'use strict';

const { createSkillOnlyProjectAdapter } = require('./skill-only-project');

module.exports = createSkillOnlyProjectAdapter({
  id: 'mistral-vibe-project',
  target: 'mistral-vibe',
  label: 'Mistral Vibe',
  rootSegments: ['.vibe'],
});
