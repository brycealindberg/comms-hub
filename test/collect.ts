export async function collect<T>(stream: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const event of stream) values.push(event);
  return values;
}
