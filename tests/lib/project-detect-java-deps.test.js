/**
 * Tests for scripts/lib/java-deps.js through project detection
 *
 * Run with: node tests/lib/project-detect-java-deps.test.js
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectProjectType, getJavaDeps } = require('../../scripts/lib/project-detect');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    passed++;
  } catch (error) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

function withProject(files, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-java-deps-'));
  try {
    for (const [name, contents] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), contents);
    }
    check(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertSpring(files) {
  withProject(files, dir => {
    const result = detectProjectType(dir);
    assert.deepEqual(result.frameworks, ['spring']);
    assert.equal(result.primary, 'spring');
  });
}

function assertNoSpring(files) {
  withProject(files, dir => {
    const result = detectProjectType(dir);
    assert.deepEqual(result.frameworks, []);
    assert.ok(result.languages.includes('java'));
  });
}

test('detects Spring Boot from a Maven parent', () => {
  assertSpring({ 'pom.xml': `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.4.0</version>
    <relativePath/>
  </parent>
  <groupId>com.example</groupId>
  <artifactId>demo</artifactId>
</project>` });
});

test('detects Spring from a Maven dependency and keeps source order', () => {
  const pom = `<project>
  <groupId>com.example</groupId>
  <artifactId>demo</artifactId>
  <dependencies>
    <dependency>
      <groupId>org.slf4j</groupId>
      <artifactId>slf4j-api</artifactId>
    </dependency>
    <dependency>
      <groupId>
        org.springframework
      </groupId>
      <artifactId>spring-webmvc</artifactId>
    </dependency>
  </dependencies>
</project>`;
  withProject({ 'pom.xml': pom }, dir => {
    assert.deepEqual(getJavaDeps(dir), [
      'org.slf4j', 'slf4j-api', 'org.springframework', 'spring-webmvc'
    ]);
  });
  assertSpring({ 'pom.xml': pom });
});

test('ignores Maven comments, exclusions and the project own coordinates', () => {
  assertNoSpring({ 'pom.xml': `<project>
  <groupId>org.springframework.samples</groupId>
  <artifactId>spring-boot-lookalike</artifactId>
  <!-- <dependency><groupId>org.springframework.boot</groupId></dependency> -->
  <dependencies>
    <dependency>
      <groupId>com.example</groupId>
      <artifactId>client</artifactId>
      <exclusions>
        <exclusion>
          <groupId>org.springframework</groupId>
          <artifactId>spring-web</artifactId>
        </exclusion>
      </exclusions>
    </dependency>
  </dependencies>
</project>` });
});

for (const [name, file, contents] of [
  ['Groovy plugin id', 'build.gradle', "plugins {\n  id 'java'\n  id 'org.springframework.boot' version '3.4.0'\n}\n"],
  ['Kotlin plugin id', 'build.gradle.kts', 'plugins {\n  id("org.springframework.boot") version "3.4.0"\n}\n'],
  ['legacy apply plugin', 'build.gradle', "apply plugin: 'org.springframework.boot'\n"],
  ['string coordinates', 'build.gradle', "dependencies {\n  implementation 'org.springframework.boot:spring-boot-starter-web'\n}\n"],
  ['versioned coordinates', 'build.gradle.kts', 'dependencies {\n  implementation("org.springframework:spring-context:${springVersion}")\n}\n'],
  ['map coordinates', 'build.gradle', "dependencies {\n  compile group: 'org.springframework', name: 'spring-core', version: '6.2.0'\n}\n"],
  ['reordered map coordinates', 'build.gradle', "dependencies {\n  implementation name: 'spring-context', version: '6.2.0', group: 'org.springframework'\n}\n"],
  ['reordered Kotlin named coordinates', 'build.gradle.kts', 'dependencies {\n  implementation(name = "spring-core", version = "6.2.0", group = "org.springframework")\n}\n'],
  ['platform inside a nested block', 'build.gradle', "subprojects {\n  dependencies {\n    implementation platform('org.springframework.boot:spring-boot-dependencies:3.4.0')\n  }\n}\n"],
  ['imported BOM', 'build.gradle', "dependencyManagement {\n  imports {\n    mavenBom 'org.springframework.boot:spring-boot-dependencies:3.4.0'\n  }\n}\n"],
  ['declaration after an excluded one', 'build.gradle', "dependencies {\n  implementation('a:b:1') { exclude group: 'c' }\n  implementation 'org.springframework:spring-core:6.2.0'\n}\n"],
  ['declaration after a Groovy assignment', 'build.gradle', "sourceCompatibility = JavaVersion.VERSION_17\ndependencies {\n  implementation 'org.springframework:spring-core:6.2.0'\n}\n"],
  ['declaration after a Kotlin assignment', 'build.gradle.kts', 'val enabled = true\ndependencies {\n  implementation("org.springframework:spring-core:6.2.0")\n}\n'],
  ['dependency handler call', 'build.gradle', "project.dependencies.add('implementation', 'org.springframework:spring-core:6.2.0')\n"],
  ['parenthesized dependencies closure', 'build.gradle', "dependencies({\n  implementation 'org.springframework:spring-core:6.2.0'\n})\n"]
]) {
  test(`detects Spring from a Gradle ${name}`, () => assertSpring({ [file]: contents }));
}

test('ignores Gradle comments, exclusions and unrelated strings', () => {
  assertNoSpring({ 'build.gradle': `plugins { id 'java' }
group = 'org.springframework.samples'
description = 'spring-boot alternative'
// implementation 'org.springframework.boot:spring-boot-starter'
/* id 'org.springframework.boot' */
repositories { maven { url 'https://repo.example.com/releases' } } // apply plugin: 'org.springframework.boot'
dependencies {
  implementation('com.example:client:1.0') {
    exclude group: 'org.springframework', module: 'spring-web'
  }
  implementation 'org.springdoc:springdoc-openapi:2.0.0'
}
` });
});

test('ignores declarations quoted in Gradle descriptions', () => {
  for (const description of [
    "'org.springframework:spring-core'",
    '"apply plugin: \'org.springframework.boot\'"',
    '\'\'\'\ndependencies { implementation "org.springframework:spring-core:6.2.0" }\n\'\'\''
  ]) {
    assertNoSpring({ 'build.gradle': `plugins { id 'java' }\ndescription = ${description}\n` });
  }
  assertNoSpring({
    'build.gradle': "dependencies {\n  implementation('a:b:1') { because 'org.springframework:spring-core' }\n}\n"
  });
});

test('ignores coordinates passed to unrelated Gradle calls', () => {
  assertNoSpring({
    'build.gradle': "notes.add('org.springframework:spring-core:6.2.0')\nnotes({ text 'org.springframework:spring-core:6.2.0' })\n"
  });
});

test('honors nested Kotlin comments and flat Groovy comments', () => {
  const plugin = 'plugins { id("org.springframework.boot") version "3.4.0" }';
  const files = name => ({ [name]: `/* disabled\n/* note */\n${plugin}\n// */\n`, 'pom.xml': '<project/>' });
  assertNoSpring(files('build.gradle.kts'));
  assertSpring(files('build.gradle'));
});

test('reads Maven values across comments and CDATA', () => {
  const pom = value => `<project><dependencies><dependency><groupId>${value}</groupId></dependency></dependencies></project>`;
  assertSpring({ 'pom.xml': pom('<!-- framework -->org.springframework') });
  assertSpring({ 'pom.xml': pom('<![CDATA[org.springframework]]>') });
});

test('reports a Spring backend with a React frontend as fullstack', () => {
  withProject({
    'build.gradle': "plugins { id 'org.springframework.boot' version '3.4.0' }\n",
    'package.json': '{"dependencies":{"react":"^19.0.0"}}'
  }, dir => assert.equal(detectProjectType(dir).primary, 'fullstack'));
});

test('returns no dependencies for missing, empty and unfinished build files', () => {
  withProject({}, dir => assert.deepEqual(getJavaDeps(dir), []));
  withProject({ 'pom.xml': '', 'build.gradle': '' }, dir => assert.deepEqual(getJavaDeps(dir), []));
  withProject({ 'pom.xml': '<project><dependency><groupId>com.example' }, dir => assert.deepEqual(getJavaDeps(dir), []));
  withProject({ 'build.gradle': "plugins { id '' }\ndependencies { implementation group: '', name: \"\" }" }, dir => assert.deepEqual(getJavaDeps(dir), []));
  withProject({ 'pom.xml': '<project><!-- <dependency>' }, dir => assert.deepEqual(getJavaDeps(dir), []));
});

test('reports a build file that cannot be read and keeps detecting', () => {
  withProject({ 'build.gradle': "plugins { id 'org.springframework.boot' }" }, dir => {
    fs.mkdirSync(path.join(dir, 'pom.xml'));
    const write = process.stderr.write;
    const messages = [];
    process.stderr.write = message => messages.push(message);
    try {
      assert.deepEqual(getJavaDeps(dir), ['org.springframework.boot']);
    } finally {
      process.stderr.write = write;
    }
    assert.equal(messages.length, 1);
    assert.match(messages[0], /Could not read pom\.xml/);
  });
});

test('keeps dependencies.add to its own arguments', () => {
  assertNoSpring({ 'build.gradle': `dependencies.add('implementation', 'a:b:1')
'org.springframework:spring-core:6.2.0'
` });
  for (const platform of ['platform', 'dependencies.platform']) {
    assertSpring({ 'build.gradle.kts':
      `dependencies.add("implementation", ${platform}("org.springframework.boot:spring-boot-dependencies:3.2.0"))` });
  }
});

test('keeps a named field through parentheses', () => {
  assertSpring({ 'build.gradle.kts': `dependencies {
  implementation(group = ("org.springframework"), name = ("spring-core"))
}` });
  assertNoSpring({ 'build.gradle': `dependencies {
  description = ('org.springframework:spring-core')
}` });
  assertSpring({ 'build.gradle': `dependencies {
  description = ('Demo')
  implementation('org.springframework:spring-core:6.2.0')
}` });
});

test('does not read a string as punctuation', () => {
  assertSpring({ 'build.gradle': `println '('
println ')'
println '}'
dependencies {
  println '}'
  println ':'
  implementation 'org.springframework:spring-core:6.2.0'
}` });
});

test('decodes character references in Maven IDs once', () => {
  const pom = groupId => ({ 'pom.xml': `<project><dependencies><dependency>
<groupId>${groupId}</groupId><artifactId>demo</artifactId>
</dependency></dependencies></project>` });
  const groupOf = groupId => {
    let deps;
    withProject(pom(groupId), dir => { deps = getJavaDeps(dir); });
    return deps[0];
  };
  assert.equal(groupOf('org.springframework&#46;boot'), 'org.springframework.boot');
  assert.equal(groupOf('org.springframework&#x2E;boot'), 'org.springframework.boot');
  assert.equal(groupOf('a&amp;#46;b'), 'a&#46;b');
  assert.equal(groupOf('<![CDATA[a&#46;b]]>'), 'a&#46;b');
  assert.equal(groupOf('a&#99999999;&unknown;b'), 'a&#99999999;&unknown;b');
});

test('reads malformed build files in linear time', () => {
  for (const [file, contents] of [
    ['build.gradle', '\\"'.repeat(100000)],
    ['build.gradle', `"${"'".repeat(200000)}x"`],
    ['build.gradle.kts', '/*'.repeat(100000)],
    ['build.gradle', 'a{'.repeat(100000)],
    ['pom.xml', '<a>'.repeat(100000)],
    ['pom.xml', '<!--'.repeat(50000)]
  ]) {
    withProject({ [file]: contents }, dir => {
      const started = process.hrtime.bigint();
      assert.deepEqual(getJavaDeps(dir), []);
      assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
    });
  }
});

console.log(`\nPassed: ${passed}\nFailed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
