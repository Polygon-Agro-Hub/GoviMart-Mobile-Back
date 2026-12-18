jest.mock("../../src/startup/database", () => ({
  collectionofficer: {
    query: jest.fn(),
  },
  plantcare: { query: jest.fn() },
  admin: { query: jest.fn() },
}));

const db = require("../../src/startup/database");
const ProductDao = require("../../src/dao/product.dao");
const productEp = require("../../src/endpoint/product.ep");

describe("Package Subscription Pricing (DB null -> 0)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("getAllProductDao selects COALESCE subscription prices and packageFee", async () => {
    const mockRows = [
      {
        id: 1,
        displayName: "Veggie Pack",
        subTotal: 1690,
        quarterlyPrice: 1590,
        halfYearPrice: 1490,
        annualPrice: 1190,
        packageType: "Recurring",
      },
    ];
    db.collectionofficer.query.mockImplementation((sql, params, cb) => {
      expect(sql).toContain("COALESCE(mp.packageFee, 0) AS subTotal");
      expect(sql).toContain("COALESCE(mp.quarterlyPrice, 0) AS quarterlyPrice");
      expect(sql).toContain("COALESCE(mp.halfYearPrice, 0) AS halfYearPrice");
      expect(sql).toContain("COALESCE(mp.annualPrice, 0) AS annualPrice");
      cb(null, mockRows);
    });

    const result = await ProductDao.getAllProductDao("");
    expect(result).toEqual(mockRows);
  });

  test("getPackageDetails returns 0 when subscription prices are null", async () => {
    db.collectionofficer.query.mockImplementation((sql, params, cb) => {
      if (sql.includes("FROM packagedetails")) {
        cb(null, [{ itemName: "Herbs", quantity: 3, productTypeId: 1 }]);
      } else {
        expect(sql).toContain("COALESCE(packageFee, 0) AS packageFee");
        expect(sql).toContain("COALESCE(quarterlyPrice, 0) AS quarterlyPrice");
        expect(sql).toContain("COALESCE(halfYearPrice, 0) AS halfYearPrice");
        expect(sql).toContain("COALESCE(annualPrice, 0) AS annualPrice");
        cb(null, [
          {
            id: 5,
            displayName: "Veggie Pack",
            packageType: "Recurring",
            packageFee: null,
            quarterlyPrice: null,
            halfYearPrice: 1490,
            annualPrice: null,
          },
        ]);
      }
    });

    const req = {
      params: { packageId: "5" },
      protocol: "http",
      get: () => "localhost",
      originalUrl: "/api/product/package/5",
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };

    await productEp.getPackageDetails(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        status: true,
        packageFee: 0,
        quarterlyPrice: 0,
        halfYearPrice: 1490,
        annualPrice: 0,
      }),
    );
  });
});
