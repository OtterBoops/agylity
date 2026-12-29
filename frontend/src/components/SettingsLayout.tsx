import type { ComponentChildren } from 'preact';
import { UnsavedBar } from './settings/UnsavedBar';

interface SettingsLayoutProps {
  children: ComponentChildren;
  wide?: boolean;
}

export const SettingsLayout = ({ children, wide = false }: SettingsLayoutProps) => (
  <div class={`mx-auto flex w-full ${wide ? 'max-w-7xl' : 'max-w-5xl'} flex-col gap-6 pb-8`}>
    <div data-stagger class="flex flex-col gap-6">
      {children}
    </div>
    <UnsavedBar />
  </div>
);
