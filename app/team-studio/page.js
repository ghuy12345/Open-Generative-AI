import { notFound } from 'next/navigation';
import TeamStudio from './team-studio';

export const dynamic = 'force-dynamic';
export const metadata = {
  title: 'Team Studio · Open Generative AI',
  description: 'Create images and videos with your own Kie.ai account.',
  robots: { index: false, follow: false },
};

export default function Page() {
  if (process.env.KIE_STUDIO_ONLY !== '1') notFound();
  return <TeamStudio />;
}
