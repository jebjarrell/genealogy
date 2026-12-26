import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  parseGedcom,
  writeGedcom,
  applyOps,
  buildGraph,
  mergePersons,
  generateChecklistStructure,
  evaluateChecklist,
  SAR_RULES,
  type Proof,
} from '../src/index.js';

const tree = parseGedcom(
  readFileSync(new URL('./fixtures/pedigree-collapse.ged', import.meta.url)),
);
const graph = buildGraph(tree);

it('preserves the evidence behind names, sex, events and families through edits and merges', () => {
  const ged = `0 HEAD
1 CHAR UTF-8
0 @A@ INDI
1 NAME Ada /One/
2 SOUR @S@
3 PAGE 123
3 DATA
4 TEXT Page one
5 CONT Page two
1 SEX F
2 SOUR @S@
1 BIRT
2 DATE 1910
2 SOUR @S@
3 OBJE @M@
0 @B@ INDI
1 NAME Ann /Two/
2 SOUR @S@
0 @F@ FAM
1 WIFE @A@
1 SOUR @S@
0 @S@ SOUR
1 TITL Register
1 REPO @R@
0 @R@ REPO
1 NAME Library
0 @M@ OBJE
1 FILE record.jpg
0 TRLR
`;
  const m = parseGedcom(ged);
  for (const out of [
    writeGedcom(m),
    writeGedcom(
      applyOps(m, [
        { kind: 'editPerson', personId: 'A', nameRaws: ['Ada /Corrected/'], at: 't' },
        { kind: 'merge', keepId: 'A', mergeId: 'B', at: 't' },
      ]),
    ),
  ]) {
    expect(out.match(/SOUR @S@/g)).toHaveLength(5);
    expect(out).toContain('0 @S@ SOUR\n1 TITL Register\n1 REPO @R@');
    expect(out).toContain('0 @R@ REPO\n1 NAME Library');
    expect(out).toContain('0 @M@ OBJE\n1 FILE record.jpg');
    expect(out).toContain(
      out.includes('Ada /Corrected/')
        ? '3 TEXT Page one\n4 CONT Page two'
        : '4 TEXT Page one\n5 CONT Page two',
    );
    expect(out).toContain('1 SEX F\n2 SOUR @S@');
    expect(out).toContain('2 SOUR @S@\n3 OBJE @M@');
  }
});

it('does not attribute a conflicting sex citation to the surviving value', () => {
  const model = parseGedcom(
    '0 HEAD\n0 @A@ INDI\n1 NAME A\n1 SEX F\n0 @B@ INDI\n1 NAME B\n1 SEX M\n2 SOUR @S@\n0 @S@ SOUR\n1 TITL Register\n0 TRLR\n',
  );
  const result = writeGedcom(mergePersons(model, 'A', 'B'));
  expect(result).toContain('1 SEX F');
  expect(result).not.toContain('1 SEX F\n2 SOUR @S@');
  expect(result).toContain('1 SOUR @S@');
});

it('retains a marriage with only an inline source and a provider identifier', () => {
  const ged = '0 HEAD\n0 @A@ INDI\n1 NAME A\n1 MARR\n2 SOUR\n3 _APID abc\n0 TRLR\n';
  expect(writeGedcom(parseGedcom(ged))).toContain('1 MARR\n2 SOUR\n3 _APID abc');
});

it('refuses a derived GEDCOM that would silently drop a citation under an unsupported field', () => {
  const model = parseGedcom(
    '0 HEAD\n0 @A@ INDI\n1 NAME A\n1 _OTHER custom\n2 SOUR @S@\n0 @S@ SOUR\n1 TITL Register\n0 TRLR\n',
  );
  expect(model.persons.size).toBe(1);
  expect(() => writeGedcom(model)).toThrow(/citation/i);
});

it('refuses to generate unresolved source pointers', () => {
  expect(() =>
    writeGedcom(
      parseGedcom('0 HEAD\n0 @P@ INDI\n1 NAME A /B/\n1 SOUR @Missing@\n0 TRLR\n'),
    ),
  ).toThrow(/source/i);
});

it('blocks a merge that would make two people each other’s parents', () => {
  expect(mergePersons(tree, 'I11', 'I3')).toBe(tree);
});

it('rejects implied self-parent edges and third spouses during replay', () => {
  const single = parseGedcom(
    '0 HEAD\n0 @P@ INDI\n1 NAME Parent\n0 @C@ INDI\n1 NAME Child\n0 @F@ FAM\n1 HUSB @P@\n1 CHIL @C@\n0 TRLR\n',
  );
  expect(
    applyOps(single, [
      {
        kind: 'linkRelationship',
        relation: 'spouse',
        familyId: 'F',
        spouseAId: 'P',
        spouseBId: 'C',
        at: 't',
      },
    ]),
  ).toBe(single);
  expect(
    applyOps(tree, [
      {
        kind: 'linkRelationship',
        relation: 'parent-child',
        familyId: 'F5',
        parentId: 'I4',
        childId: 'I11',
        at: 't',
      },
    ]),
  ).toBe(tree);
});

const record = (keys: string[], year = 1992): Proof => ({
  kind: 'record-copy',
  society: 'SAR',
  nationalNumber: '12',
  patriotName: 'Test',
  approvedYear: year,
  coveredKeys: keys,
});
it('does not award credit to disconnected, future or cross-branch evidence', () => {
  const valid = generateChecklistStructure(SAR_RULES, graph, 'I11', 'I1');
  const disconnected = generateChecklistStructure(SAR_RULES, graph, 'I1', 'I11');
  expect(
    evaluateChecklist(SAR_RULES, disconnected, [record(['service'])]).completeness,
  ).toBe(0);
  expect(evaluateChecklist(SAR_RULES, valid, [record(['service'], 3099)]).proven).toBe(
    0,
  );
  expect(
    evaluateChecklist(SAR_RULES, valid, [record(['I11->I10', 'I11->I7'])]).proven,
  ).toBe(0);
});

it('distinguishes a capped line from an unrelated deep branch', () => {
  const short = generateChecklistStructure(SAR_RULES, graph, 'I11', 'I7', {
    maxDepth: 1,
  });
  expect(short.truncated).toBe(false);
  const partial = generateChecklistStructure(SAR_RULES, graph, 'I11', 'I1', {
    maxDepth: 3,
  });
  expect(partial.truncated).toBe(true);
  expect(
    evaluateChecklist(SAR_RULES, partial, [record(['service'])]).completeness,
  ).toBeNull();
});
