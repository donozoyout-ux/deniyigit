import https from 'https';

const options = {
  hostname: 'sportapi.ai',
  port: 443,
  path: '/api/fixtures/date/2026-03-28',
  method: 'GET',
  headers: {
    'Authorization': 'Bearer sk_live_66d682e5d99b0128981ab459d4062d04f13f1cc9'
  }
};

const req = https.request(options, (res) => {
  let data = '';
  res.on('data', (d) => {
    data += d;
  });
  res.on('end', () => {
    const json = JSON.parse(data);
    console.log(JSON.stringify(json.data[0], null, 2));
  });
});

req.on('error', (error) => {
  console.error(error);
});

req.end();
