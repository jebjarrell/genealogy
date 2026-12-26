import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import { parseGedcom, linkKey, SERVICE_KEY } from '@genealogy/core';
import pedigreeGed from '../../../../packages/core/tests/fixtures/pedigree-collapse.ged?raw';
import { SarPanel } from './SarPanel.js';
import { useStore } from '../state/store.js';

describe('SarPanel — checklist surface', () => {
  beforeEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
    useStore.getState().loadModel(parseGedcom(pedigreeGed), 'sar.ged');
    useStore.getState().setFocal('I11');
  });
  afterEach(() => cleanup());

  it('renders a generated checklist with lineage links and a service item', () => {
    act(() => {
      useStore.getState().createChecklist('I1');
    });
    render(<SarPanel />);
    expect(screen.getByText(/Patriot: Alfred Root/)).toBeInTheDocument();
    // The patriot's service item is tracked separately.
    expect(screen.getByText(SAR_SERVICE_TEXT)).toBeInTheDocument();
    // 0 of N proven initially; everything unproven.
    expect(screen.getByText(/0 \/ \d+ items with evidence/)).toBeInTheDocument();
    expect(screen.getAllByText('unproven').length).toBeGreaterThan(0);
  });

  it('follows one continuous line through the record copy form', () => {
    useStore.getState().createChecklist('I1');
    render(<SarPanel />);
    fireEvent.click(screen.getAllByText('Record copy')[1]!);
    for (const [label, value] of Object.entries({
      Year: '1992',
      'National #': '123',
      'Patriot name (tie-in)': 'Alfred Root',
      'Covers gens': '2',
    })) {
      fireEvent.change(screen.getByPlaceholderText(label), { target: { value } });
    }
    fireEvent.click(screen.getByText('Add record copy'));
    expect(useStore.getState().checklists[0]!.proofs[0]).toMatchObject({
      coveredKeys: ['I11->I10', 'I10->I8'],
    });
  });

  it('does not award service-only completion to a descendant', () => {
    useStore.getState().setFocal('I1');
    const id = useStore.getState().createChecklist('I11');
    useStore.getState().addChecklistProof(id, {
      kind: 'document',
      linkKey: SERVICE_KEY,
      docId: 'missing',
    });
    render(<SarPanel />);
    expect(screen.queryByText('100%')).toBeNull();
    expect(screen.queryByText('Record copy')).toBeNull();
  });

  it('requires the user to select a route where the next generation forks', () => {
    useStore
      .getState()
      .loadModel(
        parseGedcom(
          pedigreeGed.replace(
            '0 TRLR',
            '0 @X@ INDI\n1 NAME Start /Here/\n0 @FX@ FAM\n1 HUSB @I11@\n1 CHIL @X@\n0 TRLR',
          ),
        ),
        'test.ged',
      );
    useStore.getState().setFocal('X');
    useStore.getState().createChecklist('I1');
    render(<SarPanel />);
    fireEvent.click(screen.getAllByText('Record copy')[1]!);
    for (const [label, value] of Object.entries({
      Year: '1992',
      'National #': '123',
      'Patriot name (tie-in)': 'Alfred Root',
      'Covers gens': '2',
    })) {
      fireEvent.change(screen.getByPlaceholderText(label), { target: { value } });
    }
    const submit = screen.getByText('Add record copy');
    expect(submit).toBeDisabled();
    const route = screen.getByLabelText('Line of descent') as HTMLSelectElement;
    expect(route.options).toHaveLength(3);
    fireEvent.change(route, { target: { value: route.options[1]!.value } });
    expect(submit).toBeEnabled();
    fireEvent.change(screen.getByPlaceholderText('Year'), {
      target: { value: '3099' },
    });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('Year'), {
      target: { value: '1992' },
    });
    fireEvent.click(submit);
    expect(useStore.getState().checklists[0]!.proofs[0]).toMatchObject({
      coveredKeys: ['X->I11', 'I11->I7'],
    });
  });

  it('reflects a post-1985 record copy spanning generations as proven', () => {
    let id = '';
    act(() => {
      id = useStore.getState().createChecklist('I1');
    });
    act(() => {
      useStore.getState().addChecklistProof(id, {
        kind: 'record-copy',
        coveredKeys: [linkKey('I11', 'I7'), linkKey('I7', 'I3'), linkKey('I3', 'I1')],
        society: 'DAR',
        nationalNumber: '123456',
        patriotName: 'Alfred Root',
        approvedYear: 1992,
      });
    });
    render(<SarPanel />);
    expect(screen.getAllByText('record copy').length).toBeGreaterThanOrEqual(3);
  });

  it('flags a pre-1985 record copy as insufficient', () => {
    let id = '';
    act(() => {
      id = useStore.getState().createChecklist('I1');
    });
    act(() => {
      useStore.getState().addChecklistProof(id, {
        kind: 'record-copy',
        coveredKeys: [SERVICE_KEY],
        society: 'SAR',
        nationalNumber: '777',
        patriotName: 'Alfred Root',
        approvedYear: 1979,
      });
    });
    render(<SarPanel />);
    expect(screen.getByText(/pre-1985, insufficient alone/)).toBeInTheDocument();
  });
});

const SAR_SERVICE_TEXT = 'Patriot Revolutionary War service (1775–1783)';
