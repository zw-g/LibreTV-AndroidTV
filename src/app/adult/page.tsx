'use client';

import { Suspense } from 'react';
import { Header } from '@/components/header';
import { AdultZone } from '@/components/adult-zone';
import { useAuth } from '@/components/auth';

export default function AdultPage() {
  const { verified } = useAuth();
  return (
    <div className="flex min-h-screen flex-col">
      <Header />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6">
        <Suspense>{verified ? <AdultZone /> : null}</Suspense>
      </main>
    </div>
  );
}
