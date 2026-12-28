jest.mock("../../src/startup/database", () => ({
  collectionofficer: { query: jest.fn() },
  plantcare: { query: jest.fn() },
  admin: { query: jest.fn() },
}));

const db = require("../../src/startup/database");
const productDao = require("../../src/dao/product.dao");

describe("Main packages and packageaddon Add-on loading", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("getAllProductDao filters strictly for useOfPack = 'Main', Enabled, and isValid = 1", async () => {
    db.collectionofficer.query.mockImplementation((_sql, _params, cb) => cb(null, []));
    await productDao.getAllProductDao("Regular");

    const [sql, params] = db.collectionofficer.query.mock.calls[0];
    expect(sql).toContain("mp.status = 'Enabled'");
    expect(sql).toContain("mp.isValid = 1");
    expect(sql).toContain("mp.useOfPack = 'Main'");
    expect(params).toEqual(["%Regular%"]);
  });

  test("getAddOnsForPackagesDao returns empty map when no valid mainIds provided", async () => {
    const res = await productDao.getAddOnsForPackagesDao([]);
    expect(res).toEqual({});
    expect(db.collectionofficer.query).not.toHaveBeenCalled();
  });

  test("getAddOnsForPackagesDao joins packageaddon -> marketplacepackages with Enabled, isValid=1, Add-on filter and attaches items", async () => {
    db.collectionofficer.query.mockImplementation((sql, _params, cb) => {
      if (sql.includes("FROM packageaddon pa")) {
        return cb(null, [
          {
            mainId: 534,
            id: 536,
            name: "Mobile Regular Pack Add On 1",
            image: "https://cdn/addon1.png",
            description: "Fresh add-on 1",
            price: "9.00",
            packageType: "One Time",
            endDate: null,
          },
          {
            mainId: 534,
            id: 537,
            name: "Mobile Regular Pack Add On 02",
            image: null,
            description: null,
            price: "9.00",
            packageType: "One Time",
            endDate: null,
          },
        ]);
      }
      if (sql.includes("FROM packagedetails pd")) {
        return cb(null, [
          { packageId: 536, name: "Carrots", count: 2 },
          { packageId: 536, name: "Beans", count: 1 },
        ]);
      }
      if (sql.includes("FROM definepackage df")) {
        return cb(null, [
          { packageId: 536, savings: "200.00" },
          { packageId: 537, savings: "-50.00" },
        ]);
      }
      return cb(null, []);
    });

    const map = await productDao.getAddOnsForPackagesDao([534, 534, 0, null]);
    expect(db.collectionofficer.query).toHaveBeenCalledTimes(3);

    const [addonSql, addonParams] = db.collectionofficer.query.mock.calls[0];
    expect(addonSql).toContain("FROM packageaddon pa");
    expect(addonSql).toContain("mp.status = 'Enabled'");
    expect(addonSql).toContain("mp.isValid = 1");
    expect(addonSql).toContain("mp.useOfPack = 'Add-on'");
    expect(addonParams).toEqual([534]);

    const [itemsSql, itemsParams] = db.collectionofficer.query.mock.calls[1];
    expect(itemsSql).toContain("FROM packagedetails pd");
    expect(itemsSql).toContain("WHERE pd.packageId IN");
    expect(itemsSql).not.toContain("definePackageId");
    expect(itemsParams).toEqual([536, 537]);

    const [savingsSql, savingsParams] = db.collectionofficer.query.mock.calls[2];
    expect(savingsSql).toContain("FROM definepackage df");
    expect(savingsSql).toContain("dfi.qty");
    expect(savingsSql).toContain("mi.discountedPrice");
    expect(savingsSql).toContain("mi.pkgBasePrice");
    expect(savingsParams).toEqual([536, 537, 536, 537]);

    expect(map[534]).toHaveLength(2);
    expect(map[534][0]).toEqual({
      id: 536,
      name: "Mobile Regular Pack Add On 1",
      price: 9,
      savings: 200,
      description: "Fresh add-on 1",
      image: "https://cdn/addon1.png",
      packageType: "One Time",
      endDate: null,
      totalItems: 3,
      items: [
        { name: "Carrots", count: 2 },
        { name: "Beans", count: 1 },
      ],
    });
    expect(map[534][1]).toMatchObject({
      id: 537,
      name: "Mobile Regular Pack Add On 02",
      price: 9,
      savings: 0,
      description: "",
      items: [],
      totalItems: 1,
    });
  });
});
