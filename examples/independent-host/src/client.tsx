// Browser entry of the job page: the Eachform slot with the SDK's default components.
import { EachformSlot } from '@eachform/react';
import { createRoot } from 'react-dom/client';

const sidebar = document.getElementById('job-sidebar');
const jobId = sidebar?.dataset['jobId'];
if (sidebar !== null && jobId !== undefined) {
  createRoot(sidebar).render(<EachformSlot name="job.details.sidebar" context={{ jobId }} />);
}
