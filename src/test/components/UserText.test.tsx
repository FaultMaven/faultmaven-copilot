import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { UserText } from '@faultmaven/copilot-ui/shared/ui/components/UserText';

describe('UserText', () => {
  it('sets fenced and inline code as code, and keeps the rest as typed', () => {
    const { container } = render(
      <UserText text={'Each is under its own `$` line.\n\n```\n$ kubectl get po\nNAME    READY\n```\n\nDone.'} />,
    );
    expect(container.querySelector('code')?.textContent).toBe('`$`');
    expect(container.querySelector('code span')?.className).toContain('text-[0px]');
    expect(container.querySelector('pre')?.textContent).toBe('$ kubectl get po\nNAME    READY');
    expect(container.textContent).not.toContain('```');
    expect(container.textContent).toContain('Done.');
  });

  it('keeps line breaks and indentation, which the browser would otherwise collapse', () => {
    const text = 'spec:\n  a: 1\n    b: 2';
    const { container } = render(<UserText text={text} />);
    const p = container.querySelector('p');
    expect(p?.textContent).toBe(text);
    expect(p?.className).toContain('whitespace-pre-wrap');
  });

  it('sets blank lines at the paragraph gap of a reply, and keeps them in the text', () => {
    const text = 'One\ntwo\n\nThree `x`\n \n\nFour';
    const { container } = render(<UserText text={text} />);
    const gaps = [...container.querySelectorAll('span.block')];
    expect(gaps.map((gap) => gap.textContent)).toEqual(['\n', ' \n\n']);
    gaps.forEach((gap) => expect(gap.className).toContain('leading-[8px]'));
    expect(container.textContent).toBe(text);
  });

  it('renders no markdown, redaction badge or HTML from what the user typed', () => {
    const text = '# cat /etc/hosts\n__init__ [ERROR] arr[1]\n- a\n<img src=x onerror=alert(1)>';
    const { container } = render(<UserText text={text} />);
    expect(container.textContent).toBe(text);
    expect(container.querySelector('h1, strong, ul, img, code')).toBeNull();
  });

  it('keeps the marks of inline code in the text, so a copy is what was typed', () => {
    const text = 'kill `cat /run/app.pid` or ``a ` b``';
    const { container } = render(<UserText text={text} />);
    expect(container.querySelectorAll('code')).toHaveLength(2);
    expect(container.textContent).toBe(text);
  });

  it('shows the blank line after a block once, as the block margin', () => {
    const { container } = render(<UserText text={'```\na\n```\n\n  Done.\n\nBye.'} />);
    expect(container.querySelector('p')?.textContent).toBe('  Done.\n\nBye.');
  });

  it('adds no empty paragraph between two blocks', () => {
    const { container } = render(<UserText text={'```\na\n```\n\n```\nb\n```'} />);
    expect(container.querySelectorAll('pre')).toHaveLength(2);
    expect(container.querySelector('p')).toBeNull();
  });
});
