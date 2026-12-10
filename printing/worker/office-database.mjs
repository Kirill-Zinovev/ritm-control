export function officePrintingDatabase(service) {
  async function batch(statements) {
    const response = await service.fetch('https://printing-d1.internal/query', {
      method:'POST', headers:{ 'content-type':'application/json' },
      body:JSON.stringify(statements.map(statement => statement.query)),
    });
    if (!response.ok) throw new Error('Локальная база Печати не подтвердила запрос.');
    return response.json();
  }

  function prepare(sql, params = []) {
    const query = { sql, params };
    async function all() {
      const [result] = await batch([{ query }]);
      return result;
    }
    return {
      query,
      bind:(...values) => prepare(sql, values),
      all,
      run:all,
      async first() { return (await all()).results[0] ?? null; },
    };
  }

  return { prepare, batch };
}
