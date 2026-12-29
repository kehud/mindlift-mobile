// Keep Karma independent of Capacitor's lazy-loaded web implementation.
const values = new Map<string, string>();

beforeEach(() => values.clear());

export const Preferences = {
  async get({ key }: { key: string }): Promise<{ value: string | null }> {
    return { value: values.get(key) ?? null };
  },
  async set({ key, value }: { key: string; value: string }): Promise<void> {
    values.set(key, value);
  },
  async remove({ key }: { key: string }): Promise<void> {
    values.delete(key);
  },
};
