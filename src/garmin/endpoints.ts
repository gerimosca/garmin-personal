/**
 * Undocumented Garmin Connect endpoints not wrapped by the `garmin-connect`
 * npm package. Paths confirmed against the open-source `python-garminconnect`
 * project (github.com/cyberjunky/python-garminconnect), which mirrors what
 * the official Garmin Connect web app and mobile app call.
 *
 * All paths are relative to GC_API (https://connectapi.garmin.com).
 * Call them via GarminClient#rawGet() in client.ts.
 */
export const RAW_ENDPOINTS = {
  /** GET .../wellness-service/wellness/dailyStress/{date} */
  stressDay: (date: string) => `/wellness-service/wellness/dailyStress/${date}`,

  /** GET .../usersummary-service/stats/bodybattery/daily/{start}/{end} */
  bodyBatteryRange: (start: string, end: string) =>
    `/usersummary-service/stats/bodybattery/daily/${start}/${end}`,

  /** GET .../usersummary-service/stats/respiration/daily/{start}/{end} */
  respirationRange: (start: string, end: string) =>
    `/usersummary-service/stats/respiration/daily/${start}/${end}`,

  /** GET .../wellness-service/wellness/daily/spo2/{date} */
  spo2Day: (date: string) => `/wellness-service/wellness/daily/spo2/${date}`,

  /** POST .../workout-service/schedule/{workoutId}  body: { date: 'YYYY-MM-DD' } */
  scheduleWorkout: (workoutId: string | number) => `/workout-service/schedule/${workoutId}`,

  /** DELETE .../workout-service/schedule/{scheduledWorkoutId} */
  unscheduleWorkout: (scheduledWorkoutId: string | number) =>
    `/workout-service/schedule/${scheduledWorkoutId}`,

  /** GET .../workout-service/schedule/workoutScheduleByPeriod?startDate&endDate */
  scheduledWorkoutsByPeriod: (start: string, end: string) =>
    `/workout-service/schedule/workoutScheduleByPeriod?startDate=${start}&endDate=${end}`,
} as const;
