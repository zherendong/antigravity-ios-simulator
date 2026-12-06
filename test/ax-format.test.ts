import { describe, expect, it } from 'vitest';
import { findAxNodeByQuery, formatAxTree, hitTestAxNode } from '../src/shared/ax-format.js';
import type { AxNode } from '../src/shared/types.js';

const sampleTree: AxNode = {
  type: 'Application',
  label: 'DemoApp',
  identifier: 'com.example.demo',
  frame: { x: 0, y: 0, width: 393, height: 852 },
  children: [
    {
      type: 'Other',
      frame: { x: 0, y: 0, width: 393, height: 852 },
      children: [
        {
          type: 'Button',
          identifier: 'sign_in_btn',
          label: 'Sign In',
          traits: ['button'],
          frame: { x: 24, y: 500, width: 345, height: 50 },
        },
        {
          type: 'StaticText',
          label: 'Hidden Secret',
          hidden: true,
          frame: { x: 24, y: 100, width: 100, height: 20 },
        },
        {
          type: 'Group',
          frame: { x: 0, y: 0, width: 0, height: 0 },
          children: [],
        },
      ],
    },
  ],
};

describe('ax-format', () => {
  it('prunes hidden nodes and empty generic containers', () => {
    const res = formatAxTree(sampleTree);
    expect(res.text).toContain('Button frame 24,500,345,50 (button) id="sign_in_btn" "Sign In"');
    expect(res.text).not.toContain('Hidden Secret');
    expect(res.text).not.toContain('Group frame');
    expect(res.truncated).toBe(false);
  });

  it('filters by marker substring', () => {
    const res = formatAxTree(sampleTree, { marker: 'Sign In' });
    expect(res.text).toContain('sign_in_btn');
  });

  it('truncates cleanly when maxChars is exceeded', () => {
    const res = formatAxTree(sampleTree, { maxChars: 60 });
    expect(res.truncated).toBe(true);
    expect(res.text).toContain('... [truncated]');
  });

  it('hit tests deepest visible semantic node', () => {
    const hit = hitTestAxNode(sampleTree, 100, 520);
    expect(hit?.identifier).toBe('sign_in_btn');
    const missHidden = hitTestAxNode(sampleTree, 30, 110);
    expect(missHidden?.identifier).toBe('com.example.demo');
  });

  it('finds element center by identifier or label', () => {
    const byId = findAxNodeByQuery(sampleTree, { identifier: 'sign_in_btn' });
    expect(byId?.center).toEqual({ x: 197, y: 525 });
    const byLabel = findAxNodeByQuery(sampleTree, { label: 'sign in' });
    expect(byLabel?.node.identifier).toBe('sign_in_btn');
  });
});
