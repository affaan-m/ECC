'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectProjectType, getElixirDeps } = require('../../scripts/lib/project-detect');
const { scanElixirDeps } = require('../../scripts/lib/elixir-deps');

function withMixProject(source, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecc-elixir-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'mix.exs'), source, 'utf8');
    check(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('ignores inactive Mix tuples but reads spaced and multiline dependencies', () => {
  withMixProject([
    'defmodule Example.MixProject do',
    '  @moduledoc """',
    '  To enable the web UI add {:phoenix, "~> 1.7"}',
    '  """',
    '  defp deps do',
    '    [',
    '      # {:phoenix, "~> 1.7"},',
    '      { :ecto, "~> 3.0" }, # {:disabled, "~> 1.0"}',
    '      {:custom, path: "lib/#dev"}, {:jason, "~> 1.0"},',
    '      {',
    '        :plug, "~> 1.0"}',
    '    ]',
    '  end',
    'end'
  ].join('\n'), dir => {
    assert.deepStrictEqual(getElixirDeps(dir), ['ecto', 'custom', 'jason', 'plug']);
    assert.ok(!detectProjectType(dir).frameworks.includes('phoenix'));
  });
});

test('quotes and hashes inside sigils do not hide later Mix dependencies', () => {
  withMixProject([
    'defmodule Example.MixProject do',
    '  @quote ~r/"/',
    '  @example ~S|{:disabled, 1}|',
    '  @words ~w(foo #bar)',
    '  defp deps, do: [{:phoenix, "~> 1.7"}]',
    'end'
  ].join('\n'), dir => {
    assert.deepStrictEqual(getElixirDeps(dir), ['phoenix']);
  });
});

test('Mix character literals and interpolated strings keep later dependencies visible', () => {
  for (const literal of [
    '?"', "?'", '?\\"', "?\\'", '?#',
    '"#{String.trim("\\"")}"',
    '"#{%{key: "{:disabled, 1}"}}"',
    '"""\ninline """ marker\n{:disabled, 1}\n  """',
    '~S"""\ninline """ marker\n{:disabled, 1}\n  """'
  ]) {
    withMixProject([
      'defmodule Example.MixProject do',
      '  @value ' + literal,
      '  defp deps, do: [{:phoenix, "~> 1.7"}]',
      'end'
    ].join('\n'), dir => {
      assert.deepStrictEqual(getElixirDeps(dir), ['phoenix'], literal);
    });
  }
});

test('Mix handles Unicode predicates, numbered raw sigils and tuple comments', () => {
  const cases = [
    ['@flag !?"\n{:phoenix, "~> 1.7"}', ['phoenix']],
    ['{:"phoenix", "~> 1.7"}', ['phoenix']],
    ["{:'phoenix', 1}", ['phoenix']],
    ['café?# {:phoenix, "~> 1.7"}', []],
    ['@raw ~S2"#{literal"\n{:phoenix, "~> 1.7"}', ['phoenix']],
    ['{:phoenix # note\n , "~> 1.7"}', ['phoenix']]
  ];
  for (const [source, expected] of cases) {
    withMixProject(source, dir => {
      assert.deepStrictEqual(getElixirDeps(dir), expected, source);
    });
  }
});

test('Elixir scanner fails closed for an unfinished literal', () => {
  assert.deepStrictEqual(scanElixirDeps('"unfinished\n{:phoenix, "~> 1.7"}'), []);
});
