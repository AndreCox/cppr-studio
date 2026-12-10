import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';

interface ErrorState {
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorState> {
  state: ErrorState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('CPPR Studio UI error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="empty-state" style={{ height: '100vh' }}>
          <div className="big">Unexpected UI error</div>
          <p>{this.state.error.message || 'An unexpected rendering error occurred.'}</p>
          <button
            type="button"
            className="btn primary"
            onClick={() => window.location.reload()}
          >
            Reload workspace
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
