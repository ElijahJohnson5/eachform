import { Form } from '@inertiajs/react';

import { Button } from '@/components/ui/button';

interface Props {
  name: string;
}

export default function Dashboard({ name }: Props) {
  return (
    <main className="mx-auto flex max-w-3xl items-center justify-between p-6">
      <h1 className="text-lg font-medium">Hello, {name}</h1>
      <Form action="/logout" method="post">
        <Button type="submit" variant="outline">
          Sign out
        </Button>
      </Form>
    </main>
  );
}
