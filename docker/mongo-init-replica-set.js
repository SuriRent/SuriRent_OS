const replicaSetName = "rs0";
const memberHost = "database:27017";
const hello = db.adminCommand({ hello: 1 });

if (hello.setName) {
  if (hello.setName !== replicaSetName) {
    throw new Error(`MongoDB is already configured for replica set "${hello.setName}".`);
  }
  const config = rs.conf();
  if (config.members.length !== 1 || config.members[0].host !== memberHost) {
    throw new Error("The existing MongoDB replica-set configuration does not match this Compose stack.");
  }
  print(`Replica set ${replicaSetName} is already initialized.`);
} else {
  const result = rs.initiate({
    _id: replicaSetName,
    members: [{ _id: 0, host: memberHost }],
  });
  if (result.ok !== 1) {
    throw new Error(`Replica-set initialization failed: ${JSON.stringify(result)}`);
  }
  print(`Initialized replica set ${replicaSetName} for a new database.`);
}
