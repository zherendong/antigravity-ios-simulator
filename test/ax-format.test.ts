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

  it('prunes deep branches at maxDepth without hiding shallower siblings', () => {
    const deepSiblingTree: AxNode = {
      type: 'Application',
      label: 'Root',
      frame: { x: 0, y: 0, width: 393, height: 852 },
      children: [
        {
          type: 'Group',
          label: 'DeepContainer',
          frame: { x: 0, y: 0, width: 100, height: 100 },
          children: [
            {
              type: 'Group',
              label: 'Level2',
              frame: { x: 0, y: 0, width: 100, height: 100 },
              children: [
                { type: 'StaticText', label: 'TooDeep', frame: { x: 0, y: 0, width: 50, height: 20 } },
              ],
            },
          ],
        },
        {
          type: 'Button',
          identifier: 'top_sibling_btn',
          label: 'Visible Sibling',
          frame: { x: 20, y: 700, width: 100, height: 44 },
        },
      ],
    };

    const res = formatAxTree(deepSiblingTree, { maxDepth: 2 });
    expect(res.depthPruned).toBe(true);
    expect(res.truncated).toBe(false);
    expect(res.text).not.toContain('TooDeep');
    expect(res.text).toContain('top_sibling_btn');
  });

  it('does not expose children of an unlabeled root container when maxDepth=0', () => {
    const unlabeledRoot: AxNode = {
      type: 'Window',
      frame: { x: 0, y: 0, width: 393, height: 852 },
      children: [
        { type: 'Button', label: 'A', frame: { x: 10, y: 10, width: 50, height: 30 } },
        { type: 'Button', label: 'B', frame: { x: 70, y: 10, width: 50, height: 30 } },
      ],
    };
    const res = formatAxTree(unlabeledRoot, { maxDepth: 0 });
    expect(res.nodeCount).toBe(0);
    expect(res.depthPruned).toBe(true);
    expect(res.text).toBe('');
  });

  it('hit tests deepest visible semantic node and ignores zero-sized ghost frames', () => {
    const hit = hitTestAxNode(sampleTree, 100, 520);
    expect(hit?.identifier).toBe('sign_in_btn');
    const missHidden = hitTestAxNode(sampleTree, 30, 110);
    expect(missHidden?.identifier).toBe('com.example.demo');

    const zeroSizedTree: AxNode = {
      type: 'Application',
      label: 'Root',
      frame: { x: 0, y: 0, width: 393, height: 852 },
      children: [
        { type: 'Button', label: 'Ghost', frame: { x: 50, y: 50, width: 0, height: 0 } },
      ],
    };
    expect(hitTestAxNode(zeroSizedTree, 50, 50)?.label).toBe('Root');
  });

  it('finds element center by identifier or label', () => {
    const byId = findAxNodeByQuery(sampleTree, { identifier: 'sign_in_btn' });
    expect(byId?.center).toEqual({ x: 197, y: 525 });
    const byLabel = findAxNodeByQuery(sampleTree, { label: 'sign in' });
    expect(byLabel?.node.identifier).toBe('sign_in_btn');
  });
});
