import { Alert, Button } from '@capra/core';
import { Component, type ReactNode } from 'react';

/** Shows a page's crash instead of leaving the app blank. Resets when the route changes. */
export default class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prev: { resetKey?: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: undefined });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="content">
        <div className="span-12">
          <Alert appearance="danger" title="This page hit an error"
            action={<Button size="sm" variant="secondary" onClick={() => this.setState({ error: undefined })}>Try again</Button>}>
            {this.state.error.message}
          </Alert>
        </div>
      </div>
    );
  }
}
