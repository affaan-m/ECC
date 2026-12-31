'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const skill = fs.readFileSync(path.join(root, 'skills/citation-verification/SKILL.md'), 'utf8');
const examples = [...skill.matchAll(/```python\n([\s\S]*?)```/g)].map(match => match[1]);
assert.ok(examples.length >= 2, 'expected the DOI verifier and BibTeX drift examples');

const checks = String.raw`
legacy = '10.1002/(sici)1099-0844(199912)17:4<151::aid-cbf329>3.0.co;2-p'
assert extract_dois(legacy) == [legacy], extract_dois(legacy)
assert extract_dois('10.1234/example(1)') == ['10.1234/example(1)']
assert extract_dois('10.1234/example(1)).') == ['10.1234/example(1)']
assert extract_dois('10.1234/abc+def') == ['10.1234/abc+def']
quoted = '> ~~~\n> 10.1234/synthetic\n\nReference 10.1234/real'
assert extract_dois(quoted) == ['10.1234/real'], extract_dois(quoted)
indented = '    ' + chr(96) * 3 + '\n\nReference 10.1234/valid'
assert extract_dois(indented) == ['10.1234/valid'], extract_dois(indented)
mixed = chr(96) * 3 + '\n~~~\n10.1234/synthetic\n' + chr(96) * 3 + '\n10.1234/real'
assert extract_dois(mixed) == ['10.1234/real'], extract_dois(mixed)
listed = '- ' + chr(96) * 3 + 'bash\n echo\n ' + chr(96) * 3 + '\n\nSee 10.1234/real'
assert extract_dois(listed) == ['10.1234/real'], extract_dois(listed)
numbered = '1. ' + chr(96) * 3 + '\n    10.1234/synthetic\n    ' + chr(96) * 3 + '\n\nSee 10.1234/real'
assert extract_dois(numbered) == ['10.1234/real'], extract_dois(numbered)
next_item = '- ~~~\n example\n- Citation 10.1234/real'
assert extract_dois(next_item) == ['10.1234/real'], extract_dois(next_item)

def outgoing_retraction(url, timeout=12):
    if 'crossref' in url:
        return 200, {'message': {'update-to': [{'type': 'retraction'}], 'title': ['Notice']}}
    return 200, {'id': 1, 'is_retracted': False}

fetch_json = outgoing_retraction
notice = verify_doi('10.1234/notice')
assert notice['status'] == 'VERIFIED', notice

def incoming_retraction(url, timeout=12):
    if 'crossref' in url:
        return 200, {'message': {'updated-by': [{'type': 'retraction'}]}}
    return 200, {'id': 1, 'is_retracted': False}

fetch_json = incoming_retraction
assert verify_doi('10.1234/original')['status'] == 'RETRACTED'

def partial_failure(url, timeout=12):
    return (404, None) if 'crossref' in url else (503, None)

fetch_json = partial_failure
assert verify_doi('10.1234/incomplete')['status'] == 'NETWORK_ERROR'

def unusable_crossref(url, timeout=12):
    if 'crossref' in url:
        return 200, {}
    return 200, {'id': 1, 'is_retracted': False}

fetch_json = unusable_crossref
assert verify_doi('10.1234/unusable-crossref')['status'] == 'NETWORK_ERROR'

def unusable_openalex(url, timeout=12):
    if 'crossref' in url:
        return 200, {'message': {'title': ['Usable record']}}
    return 200, {'is_retracted': False}

fetch_json = unusable_openalex
assert verify_doi('10.1234/unusable-openalex')['status'] == 'NETWORK_ERROR'
assert author_surname_matches('De Santis', 'P. De Santis', 'openalex')
assert not author_surname_matches('Li', 'Xin Liu', 'openalex')
assert check_bibtex_drift(2020, 'Li', {
    'year': 2020, 'first_author': 'Xin Liu', 'first_author_source': 'openalex',
}) == ['first-author drift: bib=Li, registry=Xin Liu']

import os
import tempfile
with tempfile.TemporaryDirectory() as directory:
    fixture = os.path.join(directory, 'citation.md')
    with open(fixture, 'w', encoding='utf-8') as handle:
        handle.write('Citation 10.1234/incomplete')
    verify_doi = lambda doi: {'doi': doi, 'status': 'NETWORK_ERROR'}
    sys.argv = ['verify_dois.py', fixture]
    assert main() == 1
`;

const result = spawnSync('python3', ['-c', `__name__ = 'citation_verification_test'\n${examples[0]}\n${examples[1]}\n${checks}`], {
  encoding: 'utf8',
  cwd: root,
});
assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
assert.ok(!skill.includes('author and year match registry metadata | Keep citation'),
  'the resolution-only CLI must not claim that it compares BibTeX metadata');
assert.ok(skill.includes('resolution and retraction checks'),
  'the skill must distinguish CLI resolution checks from separate BibTeX drift checks');
console.log('citation-verification skill examples passed');
console.log('Results: Passed: 1, Failed: 0');
