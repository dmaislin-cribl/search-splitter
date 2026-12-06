import { Text } from '@capra/core';
import type { ReactNode } from 'react';
import { Button, OverlayArrow, Tooltip, TooltipTrigger } from 'react-aria-components';

/**
 * A tiny circled "?" that shows a short explanation as soon as you point at it or focus it.
 * Capra's Tooltip waits 500 ms before it opens; this one opens after 100 ms. It is built on the same
 * react-aria primitives as Capra's Tooltip and styled with the same tokens (see .help-tip* in App.css).
 * Tooltips hold text only, never links or buttons.
 */
export default function HelpTip({ text, label, placement = 'top' }: { text: string; label: string; placement?: 'top' | 'bottom' | 'left' | 'right' }) {
  return (
    <TooltipTrigger delay={100} closeDelay={100}>
      <Button className="help-tip" aria-label={`About ${label}`}>
        <span aria-hidden="true">?</span>
      </Button>
      <Tooltip className="help-tip-pop" placement={placement} offset={8}>
        <OverlayArrow className="help-tip-arrow">
          <svg width={8} height={8} viewBox="0 0 8 8"><path d="M0 0 L4 4 L8 0" fill="currentColor" /></svg>
        </OverlayArrow>
        <Text variant="body-sm-normal" color="inherit">{text}</Text>
      </Tooltip>
    </TooltipTrigger>
  );
}

/** A section heading with a help tip beside it. */
export function HelpHeading({ children, help, as = 'h2' }: { children: ReactNode; help: string; as?: 'h2' | 'h3' }) {
  return (
    <span className="help-heading">
      <Text as={as} variant="heading-sm">{children}</Text>
      <HelpTip text={help} label={typeof children === 'string' ? children : 'this section'} />
    </span>
  );
}

/** A label with a help tip beside it, for card titles and field groups. */
export function WithHelp({ children, help, label }: { children: ReactNode; help: string; label: string }) {
  return (
    <span className="help-heading">
      {children}
      <HelpTip text={help} label={label} />
    </span>
  );
}
