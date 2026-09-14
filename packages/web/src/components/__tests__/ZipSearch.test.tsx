import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ZipSearch } from '../ZipSearch';

const mockPush = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
}));

describe('ZipSearch', () => {
  beforeEach(() => {
    mockPush.mockReset();
  });

  it('renders the input and button', () => {
    render(<ZipSearch />);
    expect(screen.getByLabelText('ZIP code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Find My Reps' })).toBeInTheDocument();
  });

  it('navigates to zip results page on valid 5-digit zip', async () => {
    const user = userEvent.setup();
    render(<ZipSearch />);

    await user.type(screen.getByLabelText('ZIP code'), '78209');
    await user.click(screen.getByRole('button', { name: 'Find My Reps' }));

    expect(mockPush).toHaveBeenCalledWith('/members/zip/78209');
  });

  it('navigates with only first 5 digits of zip+4 format', async () => {
    const user = userEvent.setup();
    render(<ZipSearch />);

    await user.type(screen.getByLabelText('ZIP code'), '78209-1234');
    await user.click(screen.getByRole('button', { name: 'Find My Reps' }));

    expect(mockPush).toHaveBeenCalledWith('/members/zip/78209');
  });

  it('shows error for invalid zip code', async () => {
    const user = userEvent.setup();
    render(<ZipSearch />);

    await user.type(screen.getByLabelText('ZIP code'), 'abc');
    await user.click(screen.getByRole('button', { name: 'Find My Reps' }));

    expect(screen.getByText('Please enter a valid 5-digit ZIP code')).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('shows error for partial zip code', async () => {
    const user = userEvent.setup();
    render(<ZipSearch />);

    await user.type(screen.getByLabelText('ZIP code'), '123');
    await user.click(screen.getByRole('button', { name: 'Find My Reps' }));

    expect(screen.getByText('Please enter a valid 5-digit ZIP code')).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('shows error for empty submission', async () => {
    const user = userEvent.setup();
    render(<ZipSearch />);

    await user.click(screen.getByRole('button', { name: 'Find My Reps' }));

    expect(screen.getByText('Please enter a valid 5-digit ZIP code')).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('clears error on new valid submission', async () => {
    const user = userEvent.setup();
    render(<ZipSearch />);

    // First trigger an error
    await user.type(screen.getByLabelText('ZIP code'), 'bad');
    await user.click(screen.getByRole('button', { name: 'Find My Reps' }));
    expect(screen.getByText('Please enter a valid 5-digit ZIP code')).toBeInTheDocument();

    // Clear and type valid zip
    await user.clear(screen.getByLabelText('ZIP code'));
    await user.type(screen.getByLabelText('ZIP code'), '90210');
    await user.click(screen.getByRole('button', { name: 'Find My Reps' }));

    expect(screen.queryByText('Please enter a valid 5-digit ZIP code')).not.toBeInTheDocument();
    expect(mockPush).toHaveBeenCalledWith('/members/zip/90210');
  });

  it('respects maxLength attribute on input', () => {
    render(<ZipSearch />);
    const input = screen.getByLabelText('ZIP code') as HTMLInputElement;
    expect(input.maxLength).toBe(10);
  });

  it('submits on Enter key press', async () => {
    const user = userEvent.setup();
    render(<ZipSearch />);

    const input = screen.getByLabelText('ZIP code');
    await user.type(input, '78209{enter}');

    expect(mockPush).toHaveBeenCalledWith('/members/zip/78209');
  });
});
