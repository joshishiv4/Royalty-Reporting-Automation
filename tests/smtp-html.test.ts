import { describe, expect, it } from 'vitest';
import { htmlEmail, htmlLink } from '../src/notify/smtp.js';

/**
 * The mailer's HTML side. It had no tests at all until the sign-off email needed
 * a real anchor (3 Dec 2026) - before that every body was escaped wholesale and
 * there was nothing to get wrong. Now one caller passes markup through, so the
 * boundary between "data, escape it" and "markup, trust it" is load-bearing and
 * is asserted here rather than at the one call site that uses it.
 */
describe('htmlLink - the one anchor the mailer builds', () => {
  it('puts the url in the href and the label in the text', () => {
    expect(htmlLink('https://form.example.test/42', 'Review & Sign Form').html).toBe(
      '<a href="https://form.example.test/42">Review &amp; Sign Form</a>',
    );
  });

  // The sign-off URL is assembled from configuration and a lesson id. A quote
  // in either closes the attribute and everything after it becomes markup -
  // in an email that goes to a family.
  it('escapes a quote in the url, so the href cannot be closed early', () => {
    const { html } = htmlLink('https://x.test/?a="><img src=x onerror=alert(1)>', 'Click');
    expect(html).not.toContain('<img');
    expect(html).toContain('&quot;&gt;&lt;img');
  });

  it('escapes the label too', () => {
    expect(htmlLink('https://x.test/', '<b>Sign</b>').html).toBe(
      '<a href="https://x.test/">&lt;b&gt;Sign&lt;/b&gt;</a>',
    );
  });
});

describe('htmlEmail - paragraphs, and what is trusted', () => {
  it('wraps each entry in a paragraph and turns newlines into breaks', () => {
    expect(htmlEmail(['Hello,', 'Line one\nLine two'])).toBe(
      '<!doctype html><html><body><p>Hello,</p><p>Line one<br>Line two</p></body></html>',
    );
  });

  // THE WHOLE POINT OF THE FRAGMENT TYPE. A plain string is data and is always
  // escaped; only something htmlLink built is passed through. If this ever
  // starts trusting strings, every name and class title WL sends becomes
  // markup in a parent's inbox.
  it('escapes a plain string even when it looks like markup', () => {
    expect(htmlEmail(['<script>alert(1)</script>'])).toBe(
      '<!doctype html><html><body><p>&lt;script&gt;alert(1)&lt;/script&gt;</p></body></html>',
    );
  });

  it('passes a fragment through unescaped', () => {
    expect(htmlEmail([htmlLink('https://x.test/', 'Go')])).toContain(
      '<p><a href="https://x.test/">Go</a></p>',
    );
  });

  it('accepts strings and fragments in one call, in order', () => {
    expect(htmlEmail(['Hello,', htmlLink('https://x.test/', 'Go'), 'Thanks'])).toBe(
      '<!doctype html><html><body><p>Hello,</p>' +
        '<p><a href="https://x.test/">Go</a></p><p>Thanks</p></body></html>',
    );
  });

  it('is an empty body rather than a crash when given nothing', () => {
    expect(htmlEmail([])).toBe('<!doctype html><html><body></body></html>');
  });
});
