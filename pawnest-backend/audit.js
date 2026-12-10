// Run on your own computer, inside pawnest-backend:
//   node audit.js                        -> only reports, changes nothing
//   node audit.js --keep you@email.com   -> makes every OTHER admin a normal user
require('dotenv').config();
const { MongoClient } = require('mongodb');

const uri = process.env.MONGODB_URI;

(async () => {
  const client = new MongoClient(uri);
  try {
    const db = client.db(process.env.DB_NAME || 'PawNest');
    const users = db.collection('user');

    const keepAt = process.argv.indexOf('--keep');
    if (keepAt !== -1) {
      const keep = process.argv[keepAt + 1];
      if (!keep || !(await users.findOne({ email: keep, role: 'admin' }))) {
        console.log('Stopped: that email is not an existing admin. Nothing changed.');
        return;
      }
      const r = await users.updateMany({ role: 'admin', email: { $ne: keep } }, { $set: { role: 'user' } });
      console.log(`Demoted ${r.modifiedCount} other admin(s).`);
    }

    console.log('\nADMINS (check that you know every one):');
    for (const u of await users.find({ role: 'admin' }).toArray()) console.log('  ', u.email);

    console.log('\nCAMPAIGN TOTALS that do not match successful donations:');
    const paid = await db.collection('donation').find({ status: 'success' }).toArray();
    for (const c of await db.collection('donationcampaigns').find().toArray()) {
      const real = paid.filter((d) => d.campaignId === String(c._id)).reduce((s, d) => s + Number(d.amount), 0);
      if (Math.abs(real - Number(c.donatedAmount || 0)) > 0.01) {
        console.log(`   ${c.petName}: shows ${c.donatedAmount}, donations add up to ${real}`);
      }
    }

    console.log('\nPRODUCTS with a bad price or stock:');
    for (const p of await db.collection('products').find().toArray()) {
      if (!(Number(p.price) > 0) || !(Number(p.stock) >= 0)) console.log('  ', p.name, p.price, p.stock, p.adderEmail);
    }
  } finally {
    await client.close();
  }
})();