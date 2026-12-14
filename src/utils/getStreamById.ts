import { useEffect, useState } from 'react';

import { getLockupDetails } from 'src/features/getLockupDetails';
import { ITokenStream } from 'src/models';

type StreamDetails = Awaited<ReturnType<typeof getLockupDetails>> | { status: 'loading' };

const useGetStreamById = (id: string, network: string) => {
  const key = `${network}/${id}`;
  const [stream, setStream] = useState<{ key: string; details: StreamDetails }>();

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let token: ITokenStream | undefined;

    const poll = async () => {
      const details = await getLockupDetails(id, network, token);
      if (stopped) return;

      if (details.status === 'found') token = details.data.token;
      setStream((previous) => {
        if (
          details.status === 'unavailable' &&
          previous?.key === key &&
          previous.details.status === 'found'
        ) {
          return previous;
        }
        return { key, details };
      });
      timer = setTimeout(poll, 3000);
    };

    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [id, network, key]);

  const details: StreamDetails = stream?.key === key ? stream.details : { status: 'loading' };
  return details;
};

export default useGetStreamById;
