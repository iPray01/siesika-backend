const app = require('./api/index');
require('dotenv').config();

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`=========================================`);
  console.log(`SieSika API running locally on port ${PORT}`);
  console.log(`📍 Endpoint: http://localhost:${PORT}/api/v1`);
  console.log(`=========================================`);
});