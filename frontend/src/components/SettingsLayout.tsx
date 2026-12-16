import type { ComponentChildren } from 'preact';
import { UnsavedBar } from './settings/UnsavedBar';

interface SettingsLayoutProps {
  children: ComponentChildren;
}

export const SettingsLayout = ({ children }: SettingsLayoutProps) => (
  <div class="mx-auto flex w-full max-w-5xl flex-col gap-6 pb-8">
    <div data-stagger class="flex flex-col gap-6">
      {children}
    </div>
    <UnsavedBar />
  </div>
);
