import { describe, expect, test } from 'vitest';
import { screen } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { Page } from '@/components/page';
import { renderWithProviders } from '../utils';

describe('Page', () => {
  test('the sidebar is the only page navigation: no section tab bar under the header', () => {
    renderWithProviders(<Routes><Route path="/activity/health" element={<Page><p>body</p></Page>} /></Routes>, { route: '/activity/health?range=7d' });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Health');
    expect(screen.queryByRole('navigation', { name: 'Activity pages' })).toBeNull();
    expect(document.querySelector('[data-section-tabs]')).toBeNull();
    expect(screen.getByText('body')).toBeInTheDocument();
  });
});
