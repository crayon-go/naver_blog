declare module "google-trends-api" {
  interface DailyTrendsOpts {
    geo: string;
    trendDate?: Date;
  }
  const _default: {
    dailyTrends(opts: DailyTrendsOpts): Promise<string>;
  };
  export default _default;
}
