import fs from "fs";
import path from "path";
import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const deployed = await deploy("ShatterBridge", { from: deployer, log: true });
  console.log(`ShatterBridge: ${deployed.address}`);

  // Hand the address + ABI to the web app.
  if (hre.network.name === "sepolia") {
    const out = path.resolve(__dirname, "../../web/src/deployment.json");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(
      out,
      JSON.stringify(
        {
          network: hre.network.name,
          chainId: hre.network.config.chainId,
          address: deployed.address,
          deployBlock: deployed.receipt?.blockNumber ?? 0,
        },
        null,
        2,
      ),
    );
    console.log(`Wrote ${out}`);
  }
};
export default func;
func.id = "deploy_shatter";
func.tags = ["ShatterBridge"];
